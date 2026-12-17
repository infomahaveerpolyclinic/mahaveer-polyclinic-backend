// Explicitly scoped, read-only projection of the 008 demonstration registry.
// No unqualified fallback, staff identities, sale history or clinical records.
import { query } from "./db.js";
import { asyncRoute } from "./security.js";

const available = async () => {
  if (process.env.MAHAVEER_CATALOG_PREVIEW === "off") return false;
  const [scope] = await query(`SELECT current_schema() AS scope,
    CASE WHEN to_regnamespace('mahaveer_demo_008') IS NULL THEN false
         ELSE has_schema_privilege('mahaveer_demo_008','USAGE') END AS allowed`);
  if (!scope.allowed || scope.scope === "mahaveer_demo_008") return false;
  const [table] = await query(
    "SELECT to_regclass('mahaveer_demo_008.mp8_demo_keys') IS NOT NULL AS present",
  );
  return table.present;
};

export const demoCatalog = asyncRoute(async (req, res) => {
  // Static SQL throughout. The caller cannot select any arbitrary table or schema.
  res.set("Cache-Control", "no-store");
  if (!(await available())) return res.json({ available: false });
  if (req.query.part === "summary") {
    const [row] =
      await query(`SELECT count(*)::int AS total FROM mahaveer_demo_008.mp8_demo_keys
      WHERE kind IN ('doctor','physio','medicine','test','refreshment')`);
    return res.json({ available: row.total > 0, total: row.total });
  }
  const refreshments = await query(`
    SELECT k.tag AS id,r.name,r.price_paise,r.stock,r.barcode,r.category,r.image_url
    FROM mahaveer_demo_008.refreshments r JOIN mahaveer_demo_008.mp8_demo_keys k
      ON k.kind='refreshment' AND k.row_id=r.id
    WHERE r.active AND k.tag ~ '^MP8-R[0-9]{3}$' AND r.name LIKE '%(Demo)'
    ORDER BY k.tag`);
  if (req.query.part === "refreshments")
    return res.json({ available: !!refreshments.length, refreshments });
  const doctors = await query(`
    SELECT k.tag AS id,k.kind AS profession,d.name,d.qualification,d.specialization,
      d.experience_years,d.consultation_fee_paise,d.image_url,
      ARRAY(SELECT to_char(s.starts_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"') FROM mahaveer_demo_008.doctor_slots s
         JOIN mahaveer_demo_008.mp8_demo_keys m ON m.kind='visit_slot' AND m.row_id=s.id
         WHERE s.doctor_id=d.id AND s.available AND s.starts_at>now()
         AND NOT EXISTS (SELECT 1 FROM mahaveer_demo_008.appointments a
           WHERE a.slot_id=s.id AND a.status NOT IN ('cancelled','no_show'))
         ORDER BY s.starts_at LIMIT 32) AS times
    FROM mahaveer_demo_008.doctors d JOIN mahaveer_demo_008.mp8_demo_keys k
      ON k.kind IN ('doctor','physio') AND k.row_id=d.id AND k.tag=d.registration_no
    WHERE d.active AND k.tag ~ '^MP8-[DP][0-9]{3}$' AND d.name LIKE '%(Demo)'
    ORDER BY k.tag`);
  const tests = await query(`
    SELECT k.tag AS id,t.code,t.name,t.category,t.sample_type,t.turnaround_hours,t.preparation,
           t.price_paise,t.image_url,t.home_collection,t.list_price_paise
      FROM mahaveer_demo_008.lab_tests t JOIN mahaveer_demo_008.mp8_demo_keys k
        ON k.kind='test' AND k.row_id=t.id AND k.tag=t.code
      WHERE t.active AND cardinality(t.component_ids)=0 AND k.tag ~ '^MP8-L[0-9]{3}$'
        AND t.name LIKE '%(Demo)' ORDER BY k.tag`);
  const medicines = await query(`
    SELECT k.tag AS id,i.sku,i.name,i.category,i.generic_name,i.manufacturer,i.pack,i.unit,
      i.next_mrp AS mrp_paise,i.next_price AS selling_price_paise,i.next_tax AS tax_bps,
      i.prescription_required,i.sellable_stock,i.image_url,i.description,i.home_delivery
      FROM mahaveer_demo_008.inventory_summary i JOIN mahaveer_demo_008.mp8_demo_keys k
        ON k.kind='medicine' AND k.row_id=i.id AND k.tag=i.sku
      WHERE i.active AND i.kind='medicine' AND k.tag ~ '^MP8-M[0-9]{3}$' AND i.name LIKE '%(Demo)'
      ORDER BY k.tag`);
  const collectionTimes = await query(`
    SELECT s.starts_at FROM mahaveer_demo_008.collection_slots s JOIN mahaveer_demo_008.mp8_demo_keys k
      ON k.kind='lab_slot' AND k.row_id=s.id
    WHERE s.active AND s.starts_at>now() AND s.capacity>(SELECT count(*)
      FROM mahaveer_demo_008.lab_orders o WHERE o.collection_slot_id=s.id)
    ORDER BY s.starts_at LIMIT 24`);
  const total =
    doctors.length + medicines.length + tests.length + refreshments.length;
  res.json({
    available: total > 0,
    total,
    doctors,
    tests,
    medicines,
    refreshments,
    collectionTimes: collectionTimes.map((s) => s.starts_at),
  });
});
