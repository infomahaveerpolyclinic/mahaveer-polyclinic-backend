BEGIN;
DROP VIEW IF EXISTS invoice_balances;
DROP VIEW IF EXISTS inventory_summary;
CREATE OR REPLACE VIEW invoice_balances AS
 SELECT i.*,COALESCE(p.paid_paise,0)::bigint AS paid_paise,(CASE WHEN i.voided_at IS NOT NULL THEN 0 ELSE i.total_paise-COALESCE(p.paid_paise,0) END)::bigint AS balance_paise,
 CASE WHEN i.voided_at IS NOT NULL THEN 'void' WHEN COALESCE(p.paid_paise,0)>=i.total_paise THEN 'paid' WHEN COALESCE(p.paid_paise,0)>0 THEN 'partial' ELSE 'unpaid' END AS payment_status
 FROM invoices i LEFT JOIN (SELECT invoice_id,SUM(CASE WHEN kind='refund' THEN -amount_paise ELSE amount_paise END) AS paid_paise FROM payments GROUP BY invoice_id) p ON p.invoice_id=i.id;
CREATE OR REPLACE VIEW inventory_summary AS
 SELECT i.*,COALESCE(SUM(b.quantity),0)::bigint AS total_stock,
 COALESCE(SUM(CASE WHEN b.expires_on>=CURRENT_DATE THEN b.quantity ELSE 0 END),0)::bigint AS sellable_stock,
 COALESCE(SUM(CASE WHEN b.expires_on<CURRENT_DATE THEN b.quantity ELSE 0 END),0)::bigint AS expired_stock,
 COALESCE(SUM(CASE WHEN b.expires_on BETWEEN CURRENT_DATE AND CURRENT_DATE+60 THEN b.quantity ELSE 0 END),0)::bigint AS expiring_stock
 FROM inventory_items i LEFT JOIN inventory_batches b ON b.item_id=i.id GROUP BY i.id;
CREATE UNIQUE INDEX IF NOT EXISTS supplier_payment_reference_unique ON supplier_payments(method,reference) WHERE method<>'cash' AND reference<>'';
INSERT INTO schema_migrations(version) VALUES('004') ON CONFLICT DO NOTHING;
COMMIT;
