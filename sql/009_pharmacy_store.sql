-- Apply once on 008. Preserve the visibility of existing listings.
BEGIN;
ALTER TABLE inventory_items ADD COLUMN IF NOT EXISTS web_published boolean NOT NULL DEFAULT true,
 ADD COLUMN IF NOT EXISTS health_group text NOT NULL DEFAULT '';
ALTER TABLE inventory_items ALTER COLUMN web_published SET DEFAULT false;
ALTER TABLE pharmacy_order_items ADD COLUMN IF NOT EXISTS reserved_until timestamptz;
CREATE INDEX IF NOT EXISTS pharmacy_holds_by_item ON pharmacy_order_items(item_id,reserved_until) WHERE reserved_until IS NOT NULL;
CREATE OR REPLACE VIEW pharmacy_availability AS
SELECT s.*,i.web_published,i.health_group,COALESCE(h.held,0)::bigint AS reserved_stock,
 GREATEST(s.sellable_stock-COALESCE(h.held,0),0)::bigint AS available_stock,
 md5(to_jsonb(i)::text) AS revision
FROM inventory_summary s JOIN inventory_items i ON i.id=s.id
LEFT JOIN (SELECT x.item_id,sum(x.quantity) AS held FROM pharmacy_order_items x JOIN pharmacy_orders o ON o.id=x.order_id
 WHERE o.status='requested' AND x.reserved_until>now() GROUP BY x.item_id) h ON h.item_id=s.id;
INSERT INTO schema_migrations(version) VALUES('009') ON CONFLICT DO NOTHING;
COMMIT;
