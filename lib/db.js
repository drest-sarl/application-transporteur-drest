// Base Postgres (Neon sur Vercel). Une seule connexion par fonction, tables créées automatiquement au 1er appel.
import pg from 'pg';

const url = process.env.DATABASE_URL || process.env.POSTGRES_URL || process.env.POSTGRES_PRISMA_URL;
let pool = globalThis.__drestPool;
if (!pool) {
  pool = new pg.Pool({
    connectionString: url,
    max: 2,
    ssl: url && !/localhost|127\.0\.0\.1/.test(url) ? { rejectUnauthorized: false } : false,
  });
  globalThis.__drestPool = pool;
}

export async function q(sql, params = []) {
  await init();
  return (await pool.query(sql, params)).rows;
}
export async function q1(sql, params = []) { return (await q(sql, params))[0] || null; }

const SCHEMA = `
CREATE TABLE IF NOT EXISTS reglages (cle text PRIMARY KEY, valeur text);
INSERT INTO reglages VALUES ('mode','simulation'), ('pause','non') ON CONFLICT DO NOTHING;

-- un colis connu chez un transporteur, avec son dernier état
CREATE TABLE IF NOT EXISTS colis (
  transporteur text NOT NULL, code text NOT NULL, commande text NOT NULL DEFAULT '',
  statut_brut text, cible text, date_creation timestamptz, date_statut timestamptz,
  echange boolean DEFAULT false, fini boolean DEFAULT false, source text,
  maj_le timestamptz DEFAULT now(), suivi_le timestamptz,
  PRIMARY KEY (transporteur, code, commande)); -- un colis peut regrouper plusieurs commandes
CREATE INDEX IF NOT EXISTS colis_commande ON colis (commande);
CREATE INDEX IF NOT EXISTS colis_suivi ON colis (fini, suivi_le NULLS FIRST);

-- commandes dont un colis a changé : à réévaluer
CREATE TABLE IF NOT EXISTS a_evaluer (commande text PRIMARY KEY, depuis timestamptz DEFAULT now(), premiere timestamptz DEFAULT now());
ALTER TABLE a_evaluer ADD COLUMN IF NOT EXISTS premiere timestamptz DEFAULT now();

-- copie légère des commandes du BO (id, statut) tenue à jour en parcourant la liste
CREATE TABLE IF NOT EXISTS commandes_bo (
  numero text PRIMARY KEY, id text, statut_code text, statut text, annulee boolean,
  colis_cree_le timestamptz, cree_le timestamptz, lu_le timestamptz DEFAULT now());
-- découverte des n° de colis créés depuis le BO (routes /shipments/…)
ALTER TABLE commandes_bo ADD COLUMN IF NOT EXISTS colis_bo_vu_le timestamptz;
ALTER TABLE commandes_bo ADD COLUMN IF NOT EXISTS colis_bo_trouves int DEFAULT 0;

-- changements de statut à appliquer (≤ 700 / heure)
CREATE TABLE IF NOT EXISTS file (
  id serial PRIMARY KEY, commande text NOT NULL, bo_id text, attendu text, cible text NOT NULL,
  transporteur text, colis text, statut_transporteur text, preciser boolean DEFAULT false,
  raison text, cree_le timestamptz DEFAULT now(),
  etat text DEFAULT 'attente', resultat text, traite_le timestamptz);
CREATE UNIQUE INDEX IF NOT EXISTS file_une_attente ON file (commande) WHERE etat = 'attente';

-- tout ce qui a été changé (ou simulé) dans le BO
CREATE TABLE IF NOT EXISTS journal (
  id serial PRIMARY KEY, date timestamptz DEFAULT now(), mode text, commande text, bo_id text,
  avant text, apres text, transporteur text, colis text, note text, ok boolean, resultat text, annule boolean DEFAULT false);
CREATE INDEX IF NOT EXISTS journal_date ON journal (date);

CREATE TABLE IF NOT EXISTS alertes (
  id serial PRIMARY KEY, date timestamptz DEFAULT now(), commande text, type text, detail text, vue boolean DEFAULT false);
CREATE UNIQUE INDEX IF NOT EXISTS alertes_uniques ON alertes (commande, type) WHERE vue = false;

CREATE TABLE IF NOT EXISTS webhooks_recus (id text PRIMARY KEY, recu_le timestamptz DEFAULT now(), evenement text, corps jsonb);

-- historique par commande (colis appris / changé, décision, vérification) : consultable par n° de commande
CREATE TABLE IF NOT EXISTS evenements (id serial PRIMARY KEY, date timestamptz DEFAULT now(), commande text, type text, detail text);
CREATE INDEX IF NOT EXISTS evenements_commande ON evenements (commande, date);

-- décision du 12/11 : statut transporteur inconnu = livraison en cours (reprise des colis déjà notés « inconnu »)
INSERT INTO a_evaluer (commande) SELECT DISTINCT commande FROM colis WHERE cible = 'inconnu' AND statut_brut <> '' ON CONFLICT DO NOTHING;
UPDATE colis SET cible = 'Livraison-en-cours' WHERE cible = 'inconnu' AND statut_brut <> '';
UPDATE alertes SET vue = true WHERE type = 'statut inconnu' AND NOT vue;
-- décision du 12/11 : « retour » dans le BO mais un colis livré → Livrée (réévaluation des commandes concernées)
INSERT INTO a_evaluer (commande) SELECT DISTINCT b.numero FROM commandes_bo b JOIN colis c ON c.commande = b.numero
  WHERE b.statut_code LIKE 'retour%' AND c.cible = 'Delevred' AND NOT c.echange ON CONFLICT DO NOTHING;
-- décision du 12/11 : « Livrée » dans le BO mais l'unique colis retourné → Retour expéditeur
INSERT INTO a_evaluer (commande) SELECT b.numero FROM commandes_bo b JOIN colis c ON c.commande = b.numero AND NOT c.echange AND c.cible <> 'ignore'
  WHERE b.statut_code = 'Delevred' GROUP BY b.numero HAVING count(*) = 1 AND bool_and(c.cible = 'retour-expediteur') ON CONFLICT DO NOTHING;
UPDATE alertes a SET vue = true FROM commandes_bo b WHERE a.commande = b.numero AND a.type = 'statut final contredit' AND NOT a.vue
  AND (b.statut_code LIKE 'retour%' OR (b.statut_code = 'Delevred' AND (SELECT count(*) FROM colis c WHERE c.commande = b.numero AND NOT c.echange AND c.cible <> 'ignore') = 1));

-- décision du 04/12 : commande en cours (statut remis par un agent) ou en point relais dont un colis est déjà livré → réévaluée (→ Livrée)
INSERT INTO a_evaluer (commande) SELECT DISTINCT b.numero FROM commandes_bo b JOIN colis c ON c.commande = b.numero
  WHERE c.cible = 'Delevred' AND NOT c.echange AND NOT coalesce(b.annulee, false)
    AND (b.statut_code IN ('attente_enlevement', 'Untreated', 'Valid', 'Inprogress', 'DEPOSIT', 'Confirmed', 'COLLECTED_BY_COURIER',
         'Collected', 'Livraison-en-cours', 'PrintQR', 'SCANNED', 'SCANNED_BY_DREST') OR b.statut_code ~* 'relais' OR b.statut ~* 'relais')
  ON CONFLICT DO NOTHING;
-- reprise de commandes anciennes demandée à l'écran (décision du 14/12)
CREATE TABLE IF NOT EXISTS reprise (numero text PRIMARY KEY, etat text DEFAULT 'attente', resultat text, cree_le timestamptz DEFAULT now(), traite_le timestamptz);
-- décision du 14/12 : AFEX « … / Récupéré » décidé par le statut actuel (avant : ignoré)
UPDATE colis SET cible = CASE WHEN statut_brut ~* '^retourn' THEN 'retour-expediteur' WHEN statut_brut ~* '^livr' THEN 'Delevred' WHEN statut_brut ~* '^annul' THEN 'retour-expediteur' ELSE 'Livraison-en-cours' END
  WHERE transporteur = 'AFEX' AND cible = 'ignore' AND statut_brut ~* 'r[ée]cup';
-- décision du 14/12 : colis d'échange pris en compte → commandes en cours / point relais avec un échange livré ou retourné réévaluées
INSERT INTO a_evaluer (commande) SELECT DISTINCT b.numero FROM commandes_bo b JOIN colis c ON c.commande = b.numero
  WHERE c.echange AND c.cible IN ('Delevred', 'retour-expediteur') AND NOT coalesce(b.annulee, false)
    AND (b.statut_code IN ('attente_enlevement', 'Untreated', 'Valid', 'Inprogress', 'DEPOSIT', 'Confirmed', 'COLLECTED_BY_COURIER',
         'Collected', 'Livraison-en-cours', 'PrintQR', 'SCANNED', 'SCANNED_BY_DREST') OR b.statut_code ~* 'relais' OR b.statut ~* 'relais')
  ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS passages (id serial PRIMARY KEY, date timestamptz DEFAULT now(), type text, resume text);
-- qui a lancé le passage (auto = cron, bouton, rattrapage, import) et quelles commandes il a touchées
ALTER TABLE passages ADD COLUMN IF NOT EXISTS declencheur text DEFAULT 'auto';
ALTER TABLE passages ADD COLUMN IF NOT EXISTS commandes jsonb;
ALTER TABLE passages ADD COLUMN IF NOT EXISTS nb int DEFAULT 0;
CREATE INDEX IF NOT EXISTS passages_date ON passages (date);
`;

let pret = globalThis.__drestDbPret;
async function init() {
  if (pret) return pret;
  if (!url) throw new Error('DATABASE_URL manquante : relier la base Neon au projet Vercel');
  // en cas d'échec (base momentanément injoignable), on réessaiera au prochain appel
  pret = pool.query(SCHEMA).then(() => true, (e) => { pret = globalThis.__drestDbPret = null; throw e; });
  globalThis.__drestDbPret = pret;
  return pret;
}

export async function reglage(cle, defaut = null) {
  const r = await q1('SELECT valeur FROM reglages WHERE cle = $1', [cle]);
  return r ? r.valeur : defaut;
}
export async function fixer(cle, valeur) {
  await q('INSERT INTO reglages VALUES ($1, $2) ON CONFLICT (cle) DO UPDATE SET valeur = EXCLUDED.valeur', [cle, String(valeur)]);
}
export async function passage(type, resume, declencheur = 'auto', commandes = null) {
  const liste = Array.isArray(commandes) ? commandes.slice(0, 2000) : null;
  await q('INSERT INTO passages (type, resume, declencheur, commandes, nb) VALUES ($1, $2, $3, $4, $5)',
    [type, typeof resume === 'string' ? resume : JSON.stringify(resume), declencheur, liste ? JSON.stringify(liste) : null, liste ? liste.length : 0]);
  // passages sans aucun changement : gardés 1 jour ; les autres 30 jours
  await q("DELETE FROM passages WHERE (nb = 0 AND type IN ('collecte', 'envoi', 'evaluer') AND date < now() - interval '1 day') OR date < now() - interval '30 days'");
  await q("DELETE FROM evenements WHERE date < now() - interval '60 days'");
}
export async function alerte(commande, type, detail) {
  await q('INSERT INTO alertes (commande, type, detail) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [commande || '—', type, detail]);
}
export async function evenement(commande, type, detail) {
  await q('INSERT INTO evenements (commande, type, detail) VALUES ($1, $2, $3)', [commande, type, detail]);
}
