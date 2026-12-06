BEGIN;
CREATE TABLE IF NOT EXISTS refreshment_sale_requests (
  request_key uuid PRIMARY KEY,
  invoice_id bigint UNIQUE REFERENCES invoices(id)
);
INSERT INTO schema_migrations(version) VALUES('007') ON CONFLICT DO NOTHING;
COMMIT;
