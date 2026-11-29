-- The file libraries (Excel, Word, PowerPoint, PDF) are allowed in every tenant by default; an ADMIN who doesn't
-- want one disallows it, which is kept as a row with allowed = false.
ALTER TABLE agentsql.python_packages ADD COLUMN IF NOT EXISTS allowed boolean NOT NULL DEFAULT true;
