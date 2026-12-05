BEGIN;
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS page_access jsonb NOT NULL DEFAULT '{}'::jsonb
  CHECK (jsonb_typeof(page_access) = 'object');
INSERT INTO schema_migrations(version) VALUES('006') ON CONFLICT DO NOTHING;
COMMIT;
