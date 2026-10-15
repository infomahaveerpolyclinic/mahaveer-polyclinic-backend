BEGIN;
-- Ten digit numbers are Indian local numbers. A uniqueness conflict stops the migration;
-- inspect the conflicting existing patients rather than silently merging medical histories.
UPDATE patients SET phone='91'||phone WHERE length(phone)=10;
INSERT INTO schema_migrations(version) VALUES('005') ON CONFLICT DO NOTHING;
COMMIT;
