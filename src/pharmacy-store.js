import express from "express";
import { asyncRoute as A, roles, fail } from "./security.js";
import { requirePage } from "./staff-page-access.js";
import { catalogImageUrl } from "./catalog-images.js";
import { isQaFixture } from "./qa-catalog.js";
import { query, transaction } from "./db.js";
import { z, text } from "./validation.js";
export const pharmacyStore = express.Router();
const R = pharmacyStore;
R.use(roles("owner", "pharmacy", "inventory"), (req, res, next) => {
  for (const page of ["inventory", "products"]) {
    requirePage(req, page, "read");
    if (!["GET", "HEAD"].includes(req.method)) requirePage(req, page, "write");
  }
  next();
});
R.get(
  "/",
  A(async (req, res) => {
    const rows =
      await query(`SELECT id,sku,barcode,name,kind,generic_name,manufacturer,category,unit,pack,prescription_required,
home_delivery,description,health_group,web_published,active,image_url,available_stock,reserved_stock,sellable_stock,
expired_stock,next_price,next_mrp,next_tax,revision FROM pharmacy_availability ORDER BY lower(name),id`);
    res.json(
      rows.map((i) => ({
        ...i,
        internal: isQaFixture(i.sku) || isQaFixture(i.name),
      })),
    );
  }),
);
// A single content-addressed image per request keeps uploads within serverless request limits.
R.post(
  "/image",
  A(async (req, res) =>
    res.json({
      image_url: await catalogImageUrl(
        "items",
        "",
        z.string().min(1).parse(req.body?.image_data),
      ),
    }),
  ),
);
const short = z.string().trim().max(160).optional(),
  norm = (s) => s.trim().toLowerCase();
const listing = z
  .object({
    sku: text,
    revision: z
      .string()
      .regex(/^[a-f0-9]{32}$/)
      .optional(),
    name: text.optional(),
    pack: short,
    prescription_required: z.boolean().optional(),
    generic_name: z.string().trim().max(200).optional(),
    manufacturer: short,
    category: short,
    health_group: short,
    description: z.string().trim().max(2000).optional(),
    home_delivery: z.boolean().optional(),
    web_published: z.boolean(),
    image_url: z.string().max(1600).url().startsWith("https://").optional(),
  })
  .strict();
R.post(
  "/save",
  A(async (req, res) => {
    const rows = z.array(listing).min(1).max(250).parse(req.body?.rows);
    if (new Set(rows.map((v) => norm(v.sku))).size !== rows.length)
      fail(400, "Each SKU must appear once.");
    const products = await transaction(async (db) => {
      await db.query("LOCK TABLE inventory_items IN SHARE ROW EXCLUSIVE MODE");
      const found = await db.query(
        "SELECT i.*,md5(to_jsonb(i)::text) AS revision FROM inventory_items i WHERE lower(i.sku)=ANY($1::text[]) OR lower(i.barcode)=ANY($1::text[]) ORDER BY id FOR UPDATE",
        [rows.map((v) => norm(v.sku))],
      );
      const pending = rows.map((v) => {
        const err = (msg, status = 400) => fail(status, v.sku + " — " + msg);
        const matches = found.filter(
            (i) =>
              norm(i.sku) === norm(v.sku) || norm(i.barcode) === norm(v.sku),
          ),
          item = matches[0];
        if (matches.length > 1 || (item && norm(item.sku) !== norm(v.sku)))
          err("Use the unique inventory SKU, not a barcode.", 409);
        if (item && (!item.active || item.kind !== "medicine"))
          err("Choose an active medicine.");
        if ((item?.revision ?? null) !== (v.revision ?? null))
          err("Product changed. Refresh and review again.", 409);
        if (
          !item &&
          (!v.name || !v.pack || v.prescription_required === undefined)
        )
          err("New products need a name, pack and Rx status.");
        if (
          item &&
          ((v.name && norm(v.name) !== norm(item.name)) ||
            (v.pack && norm(v.pack) !== norm(item.pack || item.unit)) ||
            (v.prescription_required !== undefined &&
              v.prescription_required !== item.prescription_required))
        )
          err("Name, pack or Rx differs from inventory.", 409);
        if (
          v.web_published &&
          (isQaFixture(v.sku) || isQaFixture(item?.name || v.name))
        )
          err("Internal entries cannot be published.");
        if (v.web_published && !v.image_url && !item?.image_url)
          err("Add a product image.");
        return { ...v, id: item?.id };
      });
      // Only website fields can change on an existing SKU. Receipts and corrections own stock.
      const prepared = JSON.stringify(pending);
      const incoming = `jsonb_to_recordset($1::jsonb) AS r(id bigint,sku text,name text,pack text,prescription_required boolean,generic_name text,manufacturer text,category text,health_group text,description text,home_delivery boolean,image_url text,web_published boolean)`;
      const changed = await db.query(
        `UPDATE inventory_items AS i SET generic_name=coalesce(r.generic_name,i.generic_name),
 manufacturer=coalesce(r.manufacturer,i.manufacturer),category=coalesce(r.category,i.category),health_group=coalesce(r.health_group,i.health_group),
 description=coalesce(r.description,i.description),home_delivery=coalesce(r.home_delivery,i.home_delivery),image_url=coalesce(r.image_url,i.image_url),web_published=r.web_published
 FROM ${incoming} WHERE i.id=r.id RETURNING i.id,i.sku,i.web_published`,
        [prepared],
      );
      const added = await db.query(
        `INSERT INTO inventory_items(sku,name,pack,unit,prescription_required,kind,selling_price_paise,generic_name,manufacturer,category,health_group,description,home_delivery,image_url,web_published)
 SELECT r.sku,r.name,r.pack,r.pack,r.prescription_required,'medicine',0,coalesce(r.generic_name,''),coalesce(r.manufacturer,''),coalesce(r.category,''),coalesce(r.health_group,''),coalesce(r.description,''),coalesce(r.home_delivery,false),coalesce(r.image_url,''),r.web_published FROM ${incoming}
 WHERE r.id IS NULL RETURNING id,sku,web_published`,
        [prepared],
      );
      const out = [...changed, ...added];
      if (out.length !== rows.length)
        fail(409, "Product list changed. Refresh and review.");
      const source = new Map(pending.map((v) => [norm(v.sku), v]));
      const logs = out.map((i) => {
        const row = source.get(norm(i.sku));
        return {
          entity: String(i.id),
          action: row.id ? "update" : "create",
          meta: {
            sku: i.sku,
            published: i.web_published,
            fields: Object.keys(row).filter(
              (k) => !["revision", "id"].includes(k),
            ),
          },
        };
      });
      await db.query(
        `INSERT INTO audit_logs(actor_id,action,entity_type,entity_id,metadata)
 SELECT $1,x.action,'pharmacy_product',x.entity,x.meta FROM jsonb_to_recordset($2::jsonb) AS x(entity text,action text,meta jsonb)`,
        [req.user.id, JSON.stringify(logs)],
      );
      return out;
    });
    res.json({ saved: products.length, products });
  }),
);
