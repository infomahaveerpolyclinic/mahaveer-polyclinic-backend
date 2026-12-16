BEGIN;
ALTER TABLE clinic_settings
  ADD COLUMN IF NOT EXISTS pharmacy_name text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS pharmacy_gstin text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS pharmacy_licence text NOT NULL DEFAULT '';
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS seller_snapshot jsonb;
ALTER TABLE suppliers
  ADD COLUMN IF NOT EXISTS owner_name text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS contact_name text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS licence_no text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS credit_days integer NOT NULL DEFAULT 0 CHECK (credit_days BETWEEN 0 AND 730),
  ADD COLUMN IF NOT EXISTS notes text NOT NULL DEFAULT '';
ALTER TABLE inventory_items
  ADD COLUMN IF NOT EXISTS barcode text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS hsn_code text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS manufacturer text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS category text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS pack text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS rack text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS mrp_paise bigint NOT NULL DEFAULT 0 CHECK (mrp_paise >= 0);
CREATE UNIQUE INDEX IF NOT EXISTS medicine_barcode_uq ON inventory_items(lower(barcode)) WHERE barcode<>'';
ALTER TABLE purchase_bill_lines
  ADD COLUMN IF NOT EXISTS free_quantity integer NOT NULL DEFAULT 0 CHECK(free_quantity>=0),
  ADD COLUMN IF NOT EXISTS discount_bps integer NOT NULL DEFAULT 0 CHECK(discount_bps BETWEEN 0 AND 10000),
  ADD COLUMN IF NOT EXISTS gst_bps integer NOT NULL DEFAULT 0 CHECK(gst_bps BETWEEN 0 AND 10000),
  ADD COLUMN IF NOT EXISTS discount_paise bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS gst_paise bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS total_paise bigint,
  ADD COLUMN IF NOT EXISTS mrp_paise bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS hsn_code text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS pack text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS sku text NOT NULL DEFAULT '';
UPDATE purchase_bill_lines SET total_paise=quantity*cost_price_paise WHERE total_paise IS NULL;
-- Each receipt is a distinct lot, including repeat purchases of one manufacturer's batch.
ALTER TABLE inventory_batches DROP CONSTRAINT IF EXISTS inventory_batches_item_id_batch_no_key;
CREATE UNIQUE INDEX IF NOT EXISTS receipt_batch_uq ON inventory_batches(purchase_bill_id,item_id,batch_no) WHERE purchase_bill_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS batch_lookup ON inventory_batches(item_id,batch_no);
ALTER TABLE inventory_batches
  ADD COLUMN IF NOT EXISTS tax_bps integer CHECK(tax_bps BETWEEN 0 AND 10000),
  ADD COLUMN IF NOT EXISTS mrp_paise bigint CHECK(mrp_paise>=0),
  ADD COLUMN IF NOT EXISTS hsn_code text;
ALTER TABLE invoice_items
  ADD COLUMN IF NOT EXISTS batch_id bigint REFERENCES inventory_batches(id),
  ADD COLUMN IF NOT EXISTS hsn_code text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS mrp_paise bigint NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS invoice_line_lookup ON invoice_items(invoice_id);
CREATE INDEX IF NOT EXISTS bill_time_lookup ON invoices(kind,created_at);
CREATE INDEX IF NOT EXISTS movement_ledger_idx ON stock_movements(batch_id,id);
CREATE INDEX IF NOT EXISTS dealer_history_idx ON purchase_bills(supplier_id,bill_date);
ALTER TABLE lab_tests
  ADD COLUMN IF NOT EXISTS component_ids bigint[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS audience text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS list_price_paise bigint NOT NULL DEFAULT 0 CHECK(list_price_paise>=0);
ALTER TABLE lab_order_items ADD COLUMN IF NOT EXISTS package_name text NOT NULL DEFAULT '';
ALTER TABLE refreshments ADD COLUMN IF NOT EXISTS barcode text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS category text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS reorder_level integer NOT NULL DEFAULT 5 CHECK(reorder_level>=0);
CREATE UNIQUE INDEX IF NOT EXISTS refreshment_barcode_uq ON refreshments(lower(barcode)) WHERE barcode<>'';
CREATE TABLE IF NOT EXISTS refreshment_receipts(
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 refreshment_id bigint NOT NULL REFERENCES refreshments(id),
 received integer NOT NULL CHECK(received>0),
 cost_paise bigint NOT NULL CHECK(cost_paise>=0),
 reference text NOT NULL, request_key uuid UNIQUE NOT NULL, created_by bigint NOT NULL REFERENCES users(id),
 created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS pharmacy_sale_requests (
 request_key uuid PRIMARY KEY, created_by bigint NOT NULL REFERENCES users(id),
 invoice_id bigint UNIQUE REFERENCES invoices(id)
);
CREATE TABLE IF NOT EXISTS pharmacy_order_events (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, order_id bigint NOT NULL REFERENCES pharmacy_orders(id),
 status text NOT NULL, actor_id bigint REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS pharmacy_order_events_lookup ON pharmacy_order_events(order_id,id);
-- Keep the original view column order. PostgreSQL expands i.* when a view is defined.
CREATE OR REPLACE VIEW inventory_summary AS
 SELECT i.id,i.sku,i.name,i.generic_name,i.kind,i.unit,i.prescription_required,
 i.selling_price_paise,i.tax_bps,i.reorder_level,i.active,i.image_url,i.description,i.home_delivery,
 COALESCE(SUM(b.quantity),0)::bigint AS total_stock,
 COALESCE(SUM(CASE WHEN b.expires_on>=CURRENT_DATE THEN b.quantity ELSE 0 END),0)::bigint AS sellable_stock,
 COALESCE(SUM(CASE WHEN b.expires_on<CURRENT_DATE THEN b.quantity ELSE 0 END),0)::bigint AS expired_stock,
 COALESCE(SUM(CASE WHEN b.expires_on BETWEEN CURRENT_DATE AND CURRENT_DATE+60 THEN b.quantity ELSE 0 END),0)::bigint AS expiring_stock,
 i.barcode,i.hsn_code,i.manufacturer,i.category,i.pack,i.rack,i.mrp_paise,
 COALESCE((array_agg(b.selling_price_paise ORDER BY b.expires_on,b.id) FILTER(WHERE b.quantity>0 AND b.expires_on>=CURRENT_DATE))[1],i.selling_price_paise) AS next_price,
 COALESCE((array_agg(b.tax_bps ORDER BY b.expires_on,b.id) FILTER(WHERE b.quantity>0 AND b.expires_on>=CURRENT_DATE))[1],i.tax_bps) AS next_tax,
 COALESCE((array_agg(b.mrp_paise ORDER BY b.expires_on,b.id) FILTER(WHERE b.quantity>0 AND b.expires_on>=CURRENT_DATE))[1],i.mrp_paise) AS next_mrp
 FROM inventory_items i LEFT JOIN inventory_batches b ON b.item_id=i.id GROUP BY i.id;
INSERT INTO schema_migrations(version) VALUES('008') ON CONFLICT DO NOTHING;
COMMIT;
