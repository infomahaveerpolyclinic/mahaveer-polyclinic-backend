import express from "express";
import { asyncRoute as A, audit, roles, fail } from "./security.js";
import { transaction, query } from "./db.js";
import { z, text, note, money, id } from "./validation.js";
import { applyCatalogImage } from "./catalog-images.js";
import { requirePage } from "./staff-page-access.js";
import { qaFixturePattern } from "./qa-catalog.js";

const schema = z.object({
  code: text,
  component_ids: z.array(id).max(40).optional(),
  audience: z.string().trim().max(100).optional(),
  list_price_paise: money.optional(),
  name: text,
  category: text,
  sample_type: text,
  turnaround_hours: z.coerce.number().int().min(1).max(1000),
  preparation: note,
  price_paise: money,
  reference_note: note,
  image_url: z
    .union([
      z.literal(""),
      z
        .string()
        .url()
        .refine((v) => v.startsWith("https://")),
    ])
    .default(""),
  home_collection: z.boolean().default(false),
  active: z.boolean().default(true),
});
const revision = z.string().regex(/^[0-9a-f]{32}$/);
const stock = express.Router();
export { stock as labInventory };
stock.use(roles("owner", "lab_manager", "lab"), (req, res, next) => {
  requirePage(req, "lab", "read");
  if (!["GET", "HEAD"].includes(req.method)) requirePage(req, "lab", "write");
  next();
});

// Order items refer to individual tests by ID and keep the historical package name.
const relations = `
  EXISTS(SELECT 1 FROM lab_order_items i WHERE i.test_id=t.id
    OR (i.package_name<>'' AND i.package_name=t.name)) AS used_in_orders,
  EXISTS(SELECT 1 FROM lab_partner_prices l WHERE l.test_id=t.id) AS has_rates,
  ARRAY(SELECT p.name FROM lab_tests p WHERE t.id=ANY(p.component_ids) ORDER BY p.name) AS part_of,
  ARRAY(SELECT p.name FROM lab_tests p WHERE p.active AND t.id=ANY(p.component_ids) ORDER BY p.name) AS active_parents`;
// Both the inventory and the patient site check exactly the same package links.
// Use the lab_tests alias t and the reserved label pattern as the first parameter.
export const labPrivateSql = `(t.name ~* $1 OR t.code ~* $1 OR EXISTS(
    SELECT 1 FROM lab_tests x WHERE x.id=ANY(t.component_ids)
    AND (x.name ~* $1 OR x.code ~* $1)))`;
export const labPartsReadySql = `(cardinality(t.component_ids)=0 OR
    (cardinality(t.component_ids) BETWEEN 2 AND 40 AND
      (SELECT count(*) FROM lab_tests x WHERE x.id=ANY(t.component_ids)
        AND x.active AND cardinality(x.component_ids)=0 AND (NOT t.home_collection OR x.home_collection))
          =cardinality(t.component_ids)))`;
stock.get(
  "/",
  A(async (req, res) => {
    const records = await query(
      `SELECT t.*,md5(to_jsonb(t)::text) AS revision, ${relations},
     ${labPrivateSql} AS private_listing, ${labPartsReadySql} AS parts_ready,
     a.created_at AS changed_at, u.name AS changed_by
   FROM lab_tests t
   LEFT JOIN (SELECT DISTINCT ON (entity_id) entity_id,created_at,actor_id
     FROM audit_logs WHERE entity_type='tests' ORDER BY entity_id,id DESC) a ON a.entity_id=t.id::text
   LEFT JOIN users u ON u.id=a.actor_id
   ORDER BY lower(t.name),t.id`,
      [qaFixturePattern],
    );
    res.json(records);
  }),
);
stock.get(
  "/:id/history",
  A(async (req, res) => {
    const key = id.parse(req.params.id);
    res.json(
      await query(
        `SELECT a.id,a.action,a.created_at,u.name AS actor,
    a.metadata->'fields' AS fields, a.metadata->'price_paise' AS price_paise,
    a.metadata->'active' AS active
    FROM audit_logs a LEFT JOIN users u ON u.id=a.actor_id
    WHERE a.entity_type='tests' AND a.entity_id=$1 ORDER BY a.id DESC LIMIT 30`,
        [String(key)],
      ),
    );
  }),
);
function checkRevision(row, expected) {
  if (!row) fail(404, "This test no longer exists. Refresh the inventory.");
  if (expected && row.revision !== expected)
    fail(
      409,
      "Another team member changed this listing. Close the form and refresh before trying again.",
    );
}
const readOne = async (db, key, expected) => {
  const [item] = await db.query(
    `SELECT t.*, md5(to_jsonb(t)::text) AS revision, ${relations}
     FROM lab_tests t WHERE t.id=$1 FOR UPDATE OF t`,
    [key],
  );
  checkRevision(item, expected);
  return item;
};
async function validate(db, v, old) {
  if (v.list_price_paise && v.list_price_paise < v.price_paise)
    fail(400, "List price must cover the booking price.");
  if (
    (
      await db.query(
        "SELECT id FROM lab_tests WHERE lower(trim(code))=lower($1) AND id<>$2 LIMIT 1",
        [v.code, old?.id || 0],
      )
    ).length
  )
    fail(409, "This test code is already in use. Choose another code.");
  if (
    old?.used_in_orders &&
    (old.name !== v.name ||
      old.sample_type !== v.sample_type ||
      old.reference_note !== v.reference_note ||
      old.code !== v.code ||
      [...old.component_ids].sort().join() !==
        [...v.component_ids].sort().join())
  )
    fail(
      409,
      "This listing has orders. Keep its test identity and reference details unchanged. For a replacement, pause it and add a new test.",
    );
  const ids = v.component_ids;
  if (ids.length) {
    if (
      ids.length < 2 ||
      ids.length > 40 ||
      new Set(ids).size !== ids.length ||
      ids.includes(old?.id)
    )
      fail(400, "Select between 2 and 40 different individual tests.");
    if (old?.part_of.length)
      fail(
        409,
        "Remove this test from the linked checkup before converting it.",
      );
    const parts = await db.query(
      "SELECT id,active,home_collection FROM lab_tests WHERE cardinality(component_ids)=0 AND id=ANY($1::bigint[])",
      [ids],
    );
    if (
      parts.length !== ids.length ||
      (v.active && parts.some((t) => !t.active))
    )
      fail(400, "Select active individual tests for this checkup.");
    if (v.active && v.home_collection && parts.some((t) => !t.home_collection))
      fail(400, "Each included test must allow home collection.");
  }
  if (old && (!v.active || !v.home_collection || ids.length)) {
    const [parent] = await db.query(
      "SELECT name FROM lab_tests WHERE active AND $1=ANY(component_ids) AND ($2::boolean OR home_collection) LIMIT 1",
      [old.id, Boolean(!v.active || ids.length)],
    );
    if (parent)
      fail(
        409,
        "First edit or pause the linked checkup “" + parent.name + "”.",
      );
  }
}
async function log(db, req, action, row, fields) {
  await audit(db, req.user, action, "tests", row.id, {
    code: row.code,
    name: row.name,
    active: row.active,
    price_paise: row.price_paise,
    fields,
  });
}
async function mutate(req, res) {
  const key = req.params.id ? id.parse(req.params.id) : null;
  const expected =
    key && (req.params.type !== "tests" || req.body?.revision !== undefined)
      ? revision.parse(req.body?.revision)
      : null;
  const edit = req.method === "PUT" || req.method === "POST";
  let value;
  if (edit) {
    const input = { ...req.body };
    // Existing inline catalogue art can be retained, never replaced by an untrusted data URI.
    if (key && (expected || String(input.image_url).startsWith("data:"))) {
      const [row] = await query(
        "SELECT t.image_url,md5(to_jsonb(t)::text) AS revision FROM lab_tests t WHERE t.id=$1",
        [key],
      );
      checkRevision(row, expected);
      if (
        input.image_url === row.image_url &&
        String(input.image_url).startsWith("data:")
      )
        delete input.image_url;
    }
    value = schema.parse(input);
    await applyCatalogImage("tests", "lab_tests", value, input, key);
  }
  const result = await transaction(async (db) => {
    // Packages use an ID array. Serialize infrequent catalogue writes to protect these links.
    await db.query("LOCK TABLE lab_tests IN SHARE ROW EXCLUSIVE MODE");
    const old = key ? await readOne(db, key, expected) : null;
    if (req.method === "DELETE") {
      if (old.used_in_orders)
        fail(
          409,
          "Order history uses this listing. Pause it to keep existing reports intact.",
        );
      if (old.has_rates)
        fail(
          409,
          "Partner pricing uses this listing. Remove the linked rates first or pause it.",
        );
      if (old.part_of.length)
        fail(
          409,
          "Remove this test from “" + old.part_of[0] + "” before deleting it.",
        );
      await db.query("DELETE FROM lab_tests WHERE id=$1", [key]);
      await log(db, req, "delete", old, []);
      return { id: key, deleted: true };
    }
    if (req.method === "PATCH") {
      const { active } = z.object({ active: z.boolean() }).parse(req.body);
      if (active) await validate(db, { ...old, active }, old);
      else if (old.active_parents.length)
        fail(
          409,
          "First edit or pause the linked checkup “" +
            old.active_parents[0] +
            "”.",
        );
      const [row] = await db.query(
        "UPDATE lab_tests SET active=$1 WHERE id=$2 RETURNING *",
        [active, key],
      );
      await log(db, req, active ? "resume" : "pause", row, ["active"]);
      return row;
    }
    value.component_ids ??= old?.component_ids || [];
    value.list_price_paise ??= old?.list_price_paise || 0;
    value.audience ??= old?.audience || "";
    await validate(db, value, old);
    const keys = Object.keys(value),
      args = Object.values(value);
    if (old) args.push(key);
    const sql = old
      ? `UPDATE lab_tests SET ${keys.map((k, i) => k + "=$" + (i + 1)).join(",")} WHERE id=$${args.length} RETURNING *`
      : `INSERT INTO lab_tests(${keys.join(",")}) VALUES(${keys.map((_, i) => "$" + (i + 1)).join(",")}) RETURNING *`;
    const [row] = await db.query(sql, args);
    await log(
      db,
      req,
      old ? "update" : "create",
      row,
      keys.filter(
        (k) => !old || JSON.stringify(old[k]) !== JSON.stringify(row[k]),
      ),
    );
    return row;
  });
  res.status(key ? 200 : 201).json(result);
}
export const writeLabTest = mutate;
stock.post("/", A(mutate));
stock.put("/:id", A(mutate));
stock.patch("/:id", A(mutate));
stock.delete("/:id", A(mutate));
