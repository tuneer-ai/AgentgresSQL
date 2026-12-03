-- Which bundle (template) versions were imported, so Studio can say when a newer one ships (a new version of Pingu).
-- A bundle's fingerprint is a hash of what it defines; its release is the date that content was published.
CREATE TABLE IF NOT EXISTS agentsql.bundle_installs (
  install_id   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    text NOT NULL DEFAULT agentsql.tenant(),
  name         text NOT NULL,                 -- the bundle's name ("Pingu (general-purpose agent)")
  fingerprint  text NOT NULL,
  released     text,                          -- e.g. 2026-12-03
  agents       text[] NOT NULL DEFAULT '{}',
  installed_by text,
  installed_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS bundle_installs_name ON agentsql.bundle_installs (tenant_id, name, installed_at DESC);
