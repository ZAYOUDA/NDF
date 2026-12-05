-- Schéma NDF v2 (PostgreSQL). Appliqué automatiquement au démarrage :
-- toutes les instructions sont idempotentes.

CREATE TABLE IF NOT EXISTS expenses (
  id           serial PRIMARY KEY,
  description  text        NOT NULL DEFAULT '',
  client       text        NOT NULL DEFAULT '',
  projet       text        NOT NULL DEFAULT '',
  mois         text        NOT NULL DEFAULT '',   -- date au format AAAA-MM-JJ
  categorie    text        NOT NULL DEFAULT '',
  transport    numeric     NOT NULL DEFAULT 0,
  repas        numeric     NOT NULL DEFAULT 0,
  commentaire  text        NOT NULL DEFAULT '',
  vat_lines    jsonb       NOT NULL DEFAULT '[]',
  total_ttc    numeric     NOT NULL DEFAULT 0,
  total_ht     numeric     NOT NULL DEFAULT 0,
  tva_2_6      numeric     NOT NULL DEFAULT 0,
  tva_5_5      numeric     NOT NULL DEFAULT 0,
  tva_10       numeric     NOT NULL DEFAULT 0,
  tva_20       numeric     NOT NULL DEFAULT 0,
  images       text[]      NOT NULL DEFAULT '{}',  -- chemins /uploads/<fichier>
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS expenses_mois_idx ON expenses (mois);

-- v2.1 : montant TTC indépendant de la catégorie + TVA à taux manuel
ALTER TABLE expenses ADD COLUMN IF NOT EXISTS montant   numeric NOT NULL DEFAULT 0;
ALTER TABLE expenses ADD COLUMN IF NOT EXISTS tva_autre numeric NOT NULL DEFAULT 0;

-- v2.2 : avance pour la société, suivi du remboursement
ALTER TABLE expenses ADD COLUMN IF NOT EXISTS avance       boolean NOT NULL DEFAULT false;
ALTER TABLE expenses ADD COLUMN IF NOT EXISTS rembourse    boolean NOT NULL DEFAULT false;
ALTER TABLE expenses ADD COLUMN IF NOT EXISTS rembourse_le text;
CREATE INDEX IF NOT EXISTS expenses_client_idx ON expenses (client);
