import express from "express";
import { query, transaction } from "./db.js";
import { asyncRoute as A, roles, fail, audit } from "./security.js";
import { requirePage } from "./staff-page-access.js";
import { z, id, text, date, money } from "./validation.js";
import { alert, dayIST } from "./events.js";

export const commerce = express.Router();
const R = commerce;
const buyers = roles("owner", "pharmacy", "inventory");
const short = z.string().trim().max(160).default("");
const rate = z.number().int().min(0).max(10000);
const line = z.object({
  item_id: id.optional(),
  sku: short,
  name: short,
  pack: short,
  barcode: short,
  hsn_code: short,
  manufacturer: short,
  category: short,
  image_url: z.string().url().max(1500).startsWith("https://").optional(),
  prescription_required: z.boolean().optional(),
  batch_no: text,
  expires_on: date,
  quantity: z.number().int().min(1).max(100000),
  free_quantity: z.number().int().min(0).max(100000).default(0),
  cost_price_paise: money,
  selling_price_paise: money,
  discount_bps: rate.default(0),
  gst_bps: rate.optional(),
  mrp_paise: money.optional(),
});
function rounded(amount, bps) {
  return Number((BigInt(amount) * BigInt(bps) + 5000n) / 10000n);
}
function calculate(l) {
  const base = l.quantity * l.cost_price_paise;
  const discount = rounded(base, l.discount_bps);
  const tax = rounded(base - discount, l.gst_bps || 0);
  return { discount, tax, total: base - discount + tax };
}
R.post(
  "/purchases",
  buyers,
  A(async (req, res) => {
    requirePage(req, "purchases", "write");
    const v = z
      .object({
        supplier_id: id,
        bill_number: text,
        bill_date: date,
        due_date: date,
        document_id: id,
        lines: z.array(line).min(1).max(250),
        expected_total_paise: z.number().int().positive().optional(),
      })
      .parse(req.body);
    if (v.bill_date > dayIST() || v.due_date < v.bill_date)
      fail(400, "Check the invoice and due dates.");
    let total = 0;
    v.lines.forEach((l, i) => {
      l.row = i + 1;
      if (l.expires_on < dayIST())
        fail(400, "Expired stock on row " + l.row + ".");
      Object.assign(l, calculate(l));
      total += l.total;
    });
    if (!Number.isSafeInteger(total) || total <= 0 || total > 10000000000)
      fail(400, "Invalid purchase total.");
    if (
      v.expected_total_paise !== undefined &&
      v.expected_total_paise !== total
    )
      fail(409, "The invoice total changed. Check all lines.");
    const result = await transaction(async (db) => {
      const [doc] = await db.query(
        "SELECT id FROM documents WHERE id=$1 AND purpose='supplier_bill'",
        [v.document_id],
      );
      if (!doc) fail(400, "Attach the dealer invoice before receiving stock.");
      const [dealer] = await db.query(
        "SELECT id FROM suppliers WHERE id=$1 FOR UPDATE",
        [v.supplier_id],
      );
      if (!dealer) fail(400, "Choose an existing dealer.");
      if (
        (
          await db.query(
            "SELECT id FROM purchase_bills WHERE supplier_id=$1 AND lower(trim(bill_number))=lower($2)",
            [v.supplier_id, v.bill_number],
          )
        ).length
      )
        fail(409, "This dealer invoice has already been received.");
      const [bill] = await db.query(
        "INSERT INTO purchase_bills(supplier_id,bill_number,bill_date,due_date,document_id,total_paise,created_by) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *",
        [
          v.supplier_id,
          v.bill_number,
          v.bill_date,
          v.due_date,
          v.document_id,
          total,
          req.user.id,
        ],
      );
      // Resolve newly introduced products once, before locking all existing products in ID order.
      if (v.lines.some((l) => !l.item_id))
        await db.query(
          "LOCK TABLE inventory_items IN SHARE ROW EXCLUSIVE MODE",
        );
      else await db.query("LOCK TABLE inventory_items IN ROW EXCLUSIVE MODE");
      const added = new Map();
      for (const l of v.lines
        .filter((x) => !x.item_id)
        .sort((a, b) => a.sku.localeCompare(b.sku))) {
        if (
          !l.sku ||
          !l.name ||
          !l.pack ||
          l.prescription_required === undefined ||
          l.gst_bps === undefined
        )
          fail(
            400,
            "Row " +
              l.row +
              " needs a registered item or complete new product details.",
          );
        const key = l.sku.toLowerCase();
        if (!added.has(key)) {
          const [existing] = await db.query(
            "SELECT id FROM inventory_items WHERE lower(sku)=lower($1) OR lower(barcode)=lower($1) OR ($2<>'' AND lower(sku)=lower($2))",
            [l.sku, l.barcode],
          );
          if (existing)
            fail(
              409,
              "Row " +
                l.row +
                " matches an existing product. Reload the catalog.",
            );
          const [product] = await db.query(
            "INSERT INTO inventory_items(sku,name,pack,unit,kind,barcode,hsn_code,manufacturer,category,image_url,prescription_required,selling_price_paise,tax_bps,mrp_paise) VALUES($1,$2,$3,$3,'medicine',$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id",
            [
              l.sku,
              l.name,
              l.pack,
              l.barcode,
              l.hsn_code,
              l.manufacturer,
              l.category,
              l.image_url || "",
              l.prescription_required,
              l.selling_price_paise,
              l.gst_bps,
              l.mrp_paise || 0,
            ],
          );
          added.set(key, product.id);
          await audit(db, req.user, "create", "items", product.id);
        }
        l.item_id = added.get(key);
      }
      const used = new Set();
      for (const l of [...v.lines].sort((a, b) => a.item_id - b.item_id)) {
        const [item] = await db.query(
          "SELECT * FROM inventory_items WHERE id=$1 AND active FOR UPDATE",
          [l.item_id],
        );
        if (!item) fail(400, "Choose an active product on row " + l.row + ".");
        if (item.kind === "medicine" && !(l.selling_price_paise > 0))
          fail(400, "Enter a positive selling rate for " + item.name + ".");
        const tag = item.id + ":" + l.batch_no.toLowerCase();
        if (used.has(tag))
          fail(400, "Combine duplicate batches on row " + l.row + ".");
        used.add(tag);
        for (const key of [
          "sku",
          "barcode",
          "name",
          "hsn_code",
          "pack",
          "manufacturer",
        ]) {
          if (
            l[key] &&
            item[key] &&
            item[key].trim().toLowerCase() !== l[key].toLowerCase()
          )
            fail(
              409,
              "Row " +
                l.row +
                " has a different " +
                key +
                " from the saved product.",
            );
        }
        if (
          l.prescription_required !== undefined &&
          l.prescription_required !== item.prescription_required
        )
          fail(409, "Check prescription status on row " + l.row + ".");
        const [other] = await db.query(
          "SELECT id FROM inventory_batches WHERE item_id=$1 AND lower(batch_no)=lower($2) AND expires_on<>$3 LIMIT 1",
          [item.id, l.batch_no, l.expires_on],
        );
        if (other)
          fail(
            409,
            "Expiry conflicts with the recorded batch on row " + l.row + ".",
          );
        const hsn = item.hsn_code || l.hsn_code,
          pack = item.pack || l.pack || item.unit,
          mrp = l.mrp_paise ?? item.mrp_paise;
        const saleTax = l.gst_bps ?? item.tax_bps;
        if (
          mrp &&
          l.selling_price_paise + rounded(l.selling_price_paise, saleTax) > mrp
        )
          fail(
            400,
            "Selling price including tax exceeds MRP on row " + l.row + ".",
          );
        if (
          l.barcode &&
          !item.barcode &&
          (
            await db.query(
              "SELECT id FROM inventory_items WHERE id<>$1 AND lower(sku)=lower($2)",
              [item.id, l.barcode],
            )
          ).length
        )
          fail(409, "Barcode matches another product code.");
        await db.query(
          "INSERT INTO purchase_bill_lines(purchase_bill_id,item_id,batch_no,quantity,expires_on,cost_price_paise,selling_price_paise,free_quantity,discount_bps,gst_bps,discount_paise,gst_paise,total_paise,hsn_code,pack,sku,mrp_paise) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)",
          [
            bill.id,
            item.id,
            l.batch_no,
            l.quantity,
            l.expires_on,
            l.cost_price_paise,
            l.selling_price_paise,
            l.free_quantity,
            l.discount_bps,
            l.gst_bps || 0,
            l.discount,
            l.tax,
            l.total,
            hsn,
            pack,
            item.sku,
            mrp,
          ],
        );
        const qty = l.quantity + l.free_quantity;
        const [lot] = await db.query(
          "INSERT INTO inventory_batches(item_id,supplier_id,batch_no,expires_on,quantity,cost_price_paise,selling_price_paise,purchase_bill_id,tax_bps,mrp_paise,hsn_code) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id",
          [
            item.id,
            v.supplier_id,
            l.batch_no,
            l.expires_on,
            qty,
            Math.round((l.quantity * l.cost_price_paise - l.discount) / qty),
            l.selling_price_paise,
            bill.id,
            saleTax,
            mrp,
            hsn,
          ],
        );
        await db.query(
          "UPDATE inventory_items SET selling_price_paise=$1,barcode=$2,hsn_code=$3,pack=$4,mrp_paise=$5,tax_bps=$6,manufacturer=$7 WHERE id=$8",
          [
            l.selling_price_paise,
            item.barcode || l.barcode,
            hsn,
            pack,
            mrp,
            saleTax,
            item.manufacturer || l.manufacturer,
            item.id,
          ],
        );
        await db.query(
          "INSERT INTO stock_movements(batch_id,quantity,kind,reason,created_by) VALUES($1,$2,'receive',$3,$4)",
          [
            lot.id,
            qty,
            "Supplier bill " + v.bill_number + " (#" + bill.id + ")",
            req.user.id,
          ],
        );
      }
      await alert(db, "purchase_received", "purchase", bill.id);
      await audit(db, req.user, "receive_bill", "purchase", bill.id);
      return bill;
    });
    res.status(201).json(result);
  }),
);

R.get(
  "/purchases",
  roles("owner", "pharmacy", "inventory", "accountant"),
  A(async (req, res) => {
    requirePage(req, "purchases", "read");
    const dealer = req.query.dealer ? id.parse(req.query.dealer) : null;
    const rows = await query(
      `SELECT b.*,s.name AS supplier_name,u.name AS received_by,
 COALESCE((
   SELECT json_agg(t ORDER BY t.id)
   FROM (SELECT l.*,i.name,i.barcode,i.manufacturer FROM purchase_bill_lines l
         JOIN inventory_items i ON i.id=l.item_id WHERE l.purchase_bill_id=b.id) t
 ), '[]'::json) AS lines,
 COALESCE((SELECT json_agg(t ORDER BY t.id) FROM (SELECT p.*,u.name AS recorded_by FROM supplier_payments p JOIN users u ON u.id=p.created_by WHERE p.purchase_bill_id=b.id)t),'[]') AS payments
 FROM purchase_balances b JOIN suppliers s ON s.id=b.supplier_id JOIN users u ON u.id=b.created_by
 WHERE ($1::bigint IS NULL OR b.supplier_id=$1) ORDER BY b.bill_date DESC,b.id DESC`,
      [dealer],
    );
    res.json(rows);
  }),
);
R.get(
  "/commerce/sales/:kind",
  roles(
    "owner",
    "pharmacy",
    "lab",
    "lab_manager",
    "receptionist",
    "accountant",
  ),
  A(async (req, res) => {
    const kind = z
      .enum(["pharmacy", "refreshment", "lab"])
      .parse(req.params.kind);
    const staff = {
      pharmacy: ["pharmacy"],
      lab: ["lab", "lab_manager"],
      refreshment: ["receptionist"],
    };
    if (!["owner", "accountant", ...staff[kind]].includes(req.user.role))
      fail(403, "Department access required.");
    requirePage(req, "billing", "read");
    requirePage(
      req,
      req.user.role === "accountant"
        ? "billing"
        : kind === "refreshment"
          ? "refreshments"
          : kind,
      "read",
    );
    const from = date.parse(req.query.from || dayIST().slice(0, 8) + "01"),
      to = date.parse(req.query.to || dayIST());
    if (from > to || Date.parse(to) - Date.parse(from) > 366 * 86400000)
      fail(400, "Choose a date range up to one year.");
    const sales = await query(
      `SELECT i.id,i.invoice_no,i.total_paise,i.discount_paise,i.tax_paise,i.paid_paise,i.balance_paise,i.created_at,i.payment_status,
 p.name AS patient_name,p.patient_no,u.name AS billed_by,o.delivery_mode,o.id AS order_id,
 (SELECT json_agg(t ORDER BY t.id) FROM (SELECT l.id,l.description,l.quantity,l.line_total_paise,l.hsn_code,b.batch_no,s.name AS dealer,pb.bill_number,m.sku,m.barcode
 FROM invoice_items l LEFT JOIN inventory_batches b ON b.id=l.batch_id LEFT JOIN suppliers s ON s.id=b.supplier_id LEFT JOIN purchase_bills pb ON pb.id=b.purchase_bill_id LEFT JOIN inventory_items m ON m.id=l.item_id WHERE l.invoice_id=i.id)t) AS lines,
 COALESCE((SELECT json_agg(json_build_object('method',q.method,'kind',q.kind,'amount',q.amount_paise,'reference',q.reference) ORDER BY q.id) FROM payments q WHERE q.invoice_id=i.id),'[]') AS payments
 FROM invoice_balances i JOIN users u ON u.id=i.created_by LEFT JOIN patients p ON p.id=i.patient_id LEFT JOIN pharmacy_orders o ON o.invoice_id=i.id
 WHERE i.kind=$1 AND i.voided_at IS NULL AND i.created_at>=$2::date AND i.created_at<($3::date+1) ORDER BY i.id DESC`,
      [kind, from, to],
    );
    res.json(sales);
  }),
);

R.post(
  "/refreshments/receipts",
  roles("owner"),
  A(async (req, res) => {
    const v = z
      .object({
        refreshment_id: id,
        received: z.number().int().positive().max(100000),
        cost_paise: money,
        reference: text,
        request_key: z.string().uuid(),
      })
      .parse(req.body);
    const receipt = await transaction(async (db) => {
      const [item] = await db.query(
        "UPDATE refreshments SET stock=stock+$1 WHERE id=$2 AND active RETURNING id",
        [v.received, v.refreshment_id],
      );
      if (!item) fail(400, "Select an active refreshment.");
      const [r] = await db.query(
        "INSERT INTO refreshment_receipts(refreshment_id,received,cost_paise,reference,request_key,created_by) VALUES($1,$2,$3,$4,$5,$6) RETURNING *",
        [
          item.id,
          v.received,
          v.cost_paise,
          v.reference,
          v.request_key,
          req.user.id,
        ],
      );
      await audit(db, req.user, "receive", "refreshments", item.id, {
        receipt: r.id,
      });
      return r;
    });
    res.status(201).json(receipt);
  }),
);
R.get(
  "/refreshments/receipts",
  roles("owner"),
  A(async (req, res) => {
    res.json(
      await query(
        "SELECT r.*,p.name,u.name AS operator FROM refreshment_receipts r JOIN refreshments p ON p.id=r.refreshment_id JOIN users u ON u.id=r.created_by ORDER BY r.id DESC LIMIT 500",
      ),
    );
  }),
);
