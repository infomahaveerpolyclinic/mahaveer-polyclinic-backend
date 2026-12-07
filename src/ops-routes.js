import { canUsePage, hasPageOverrides } from "./staff-page-access.js";
import { applyCatalogImage } from "./catalog-images.js";
import express from "express";
import { query, transaction } from "./db.js";
import {
  asyncRoute as A,
  roles,
  operations,
  fail,
  audit,
  doctorId,
  canAccessPatient,
} from "./security.js";
import { z, id, text, note, money, date, phone } from "./validation.js";
import { alert, notifyPatient, portalLink, dayIST } from "./events.js";
import { createInvoice, dispense } from "./billing.js";
import { recordPayment } from "./clinic.js";
import { whatsappReady } from "./whatsapp.js";
export const opsRoutes = express.Router();
const R = opsRoutes;
const financeRoles = ["owner", "receptionist", "accountant"];
const url = z
  .union([
    z.literal(""),
    z
      .string()
      .url()
      .refine((s) => s.startsWith("https://"), "Use an HTTPS image URL"),
  ])
  .default("");
R.get(
  "/alerts",
  roles(...operations),
  A(async (req, res) =>
    res.json(
      await query(
        "SELECT a.*,d.title,d.message,d.severity,d.category,r.read_at FROM alerts a JOIN alert_definitions d ON d.code=a.code LEFT JOIN alert_reads r ON r.alert_id=a.id AND r.user_id=$1 WHERE $2=ANY(d.audience) AND a.resolved_at IS NULL ORDER BY a.id DESC LIMIT 200",
        [req.user.id, req.user.role],
      ),
    ),
  ),
);
R.get(
  "/alerts/definitions",
  roles(...operations),
  A(async (req, res) =>
    res.json(
      await query(
        "SELECT * FROM alert_definitions WHERE $1=ANY(audience) ORDER BY category,code",
        [req.user.role],
      ),
    ),
  ),
);
R.post(
  "/alerts/:id/read",
  roles(...operations),
  A(async (req, res) => {
    await query(
      "INSERT INTO alert_reads(alert_id,user_id) SELECT a.id,$2 FROM alerts a JOIN alert_definitions d ON d.code=a.code WHERE a.id=$1 AND $3=ANY(d.audience) ON CONFLICT DO NOTHING",
      [id.parse(req.params.id), req.user.id, req.user.role],
    );
    res.json({ ok: true });
  }),
);
R.get(
  "/ops/catalog",
  roles(...operations),
  A(async (req, res) => {
    const data = {};
    if (
      ["owner", "receptionist", "lab", "lab_manager"].includes(req.user.role) &&
      (!hasPageOverrides(req.user) || canUsePage(req.user, "lab", "read") || canUsePage(req.user, "lab-exchange", "read"))
    ) {
      data.partners = await query("SELECT * FROM lab_partners ORDER BY name");
      data.collection_slots = await query(
        "SELECT * FROM collection_slots WHERE starts_at>now() ORDER BY starts_at",
      );
      data.partner_prices = await query(
        "SELECT p.*,t.name AS test_name,l.name AS partner_name FROM lab_partner_prices p JOIN lab_tests t ON t.id=p.test_id JOIN lab_partners l ON l.id=p.partner_id",
      );
    }
    if (["owner", "receptionist"].includes(req.user.role) && canUsePage(req.user, "refreshments", "read"))
      data.refreshments = await query(
        "SELECT * FROM refreshments ORDER BY name",
      );
    res.json(data);
  }),
);
R.get(
  "/ops/settings",
  roles("owner"),
  A(async (req, res) =>
    res.json((await query("SELECT * FROM clinic_settings WHERE id=1"))[0]),
  ),
);
R.patch(
  "/ops/settings",
  roles("owner"),
  A(async (req, res) => {
    const v = z
      .object({
        upi_id: z
          .string()
          .trim()
          .max(120)
          .refine((s) => !s || /^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+$/.test(s)),
        upi_payee: z.string().trim().max(150),
        about_text: z.string().max(5000),
        reminder_ahead: z.number().int().min(1).max(20),
        average_visit_minutes: z.number().int().min(1).max(120),
        doctor_discount_bps: z.number().int().min(0).max(5000),
      })
      .parse(req.body);
    await query(
      "UPDATE clinic_settings SET upi_id=$1,upi_payee=$2,about_text=$3,reminder_ahead=$4,average_visit_minutes=$5,doctor_discount_bps=$6,updated_at=now() WHERE id=1",
      Object.values(v),
    );
    await audit({ query }, req.user, "update", "clinic_settings", 1);
    res.json({ ok: true });
  }),
);
R.get(
  "/ops/notifications",
  roles("owner"),
  A(async (req, res) =>
    res.json({
      configured: whatsappReady(),
      rows: await query(
        "SELECT o.id,o.event,o.status,o.attempts,o.error_code,o.created_at,o.sent_at,p.name AS patient_name FROM notification_outbox o LEFT JOIN patients p ON p.id=o.patient_id ORDER BY o.id DESC LIMIT 200",
      ),
    }),
  ),
);
R.post(
  "/ops/notifications/:id/retry",
  roles("owner"),
  A(async (req, res) => {
    const rows = await query(
      "UPDATE notification_outbox SET status='pending',attempts=0,next_attempt_at=now(),error_code=NULL WHERE id=$1 AND status IN ('failed','blocked') RETURNING id",
      [id.parse(req.params.id)],
    );
    if (!rows.length)
      fail(409, "Only blocked or failed messages can be retried.");
    await audit({ query }, req.user, "retry", "notification", rows[0].id);
    res.json({ ok: true });
  }),
);
const extraCatalog = {
  partners: {
    table: "lab_partners",
    schema: z.object({
      name: text,
      contact_name: z.string().max(200).default(""),
      phone,
      email: z.union([z.literal(""), z.string().email()]).default(""),
      address: note,
      registration_no: z.string().max(100).default(""),
      active: z.boolean().default(true),
    }),
  },
  refreshments: {
    table: "refreshments",
    schema: z.object({
      name: text,
      price_paise: money,
      stock: z.number().int().min(0).max(100000),
      active: z.boolean(),
      image_url: url,
    }),
  },
};
async function writeCatalog(req, res) {
  const type = req.params.type ?? "refreshments";
  const def = extraCatalog[type];
  if (!def) fail(404, "Catalog not found.");
  const v = def.schema.parse(req.body);
  const recordId = req.params.id ? id.parse(req.params.id) : null;
  const expectedStock = type === "refreshments" && recordId
    ? z.number().int().nonnegative().optional().parse(req.body.expected_stock)
    : undefined;
  await applyCatalogImage(type, def.table, v, req.body, recordId);
  const keys = Object.keys(v),
    values = Object.values(v);
  let sql = `INSERT INTO ${def.table}(${keys.join(",")}) VALUES(${keys.map((_, i) => "$" + (i + 1)).join(",")}) RETURNING *`;
  if (req.params.id) {
    values.push(recordId);
    sql = `UPDATE ${def.table} SET ${keys.map((k, i) => k + "=$" + (i + 1)).join(",")} WHERE id=$${values.length}`;
    if (expectedStock !== undefined) {
      values.push(expectedStock);
      sql += ` AND stock=$${values.length}`;
    }
    sql += " RETURNING *";
  }
  const [r] = await query(sql, values);
  if (!r && expectedStock !== undefined && (await query("SELECT 1 FROM refreshments WHERE id=$1", [recordId])).length)
    fail(409, "Stock changed while you were editing. Reopen this product to use the latest count.");
  if (!r) fail(404, "Record not found.");
  await alert(
    { query },
    type === "partners" ? "lab_partner_added" : "catalog_updated",
    type,
    r.id,
  );
  await audit({ query }, req.user, "catalog_update", type, r.id);
  res.json(r);
}
// Refreshment inventory is administered exclusively by the owner.
// Reception staff may read the catalog and create sales, never create/edit stock.
R.post("/ops/catalog/refreshments", roles("owner"), A(writeCatalog));
R.post("/ops/catalog/:type", roles("owner"), A(writeCatalog));
R.put("/ops/catalog/:type/:id", roles("owner"), A(writeCatalog));
R.post(
  "/ops/partner-prices",
  roles("owner"),
  A(async (req, res) => {
    const v = z
      .object({ partner_id: id, test_id: id, price_paise: money })
      .parse(req.body);
    await query(
      "INSERT INTO lab_partner_prices(partner_id,test_id,price_paise) VALUES($1,$2,$3) ON CONFLICT(partner_id,test_id) DO UPDATE SET price_paise=EXCLUDED.price_paise",
      [v.partner_id, v.test_id, v.price_paise],
    );
    await audit(
      { query },
      req.user,
      "price_update",
      "lab_partner",
      v.partner_id,
    );
    res.json({ ok: true });
  }),
);
R.post(
  "/ops/collection-slots",
  roles("owner", "lab_manager"),
  A(async (req, res) => {
    const v = z
      .object({
        starts_at: z.string().datetime({ offset: true }),
        ends_at: z.string().datetime({ offset: true }),
        capacity: z.number().int().min(1).max(100),
      })
      .parse(req.body);
    if (
      new Date(v.starts_at) <= new Date() ||
      new Date(v.ends_at) <= new Date(v.starts_at)
    )
      fail(400, "Choose a valid future collection window.");
    const [s] = await query(
      "INSERT INTO collection_slots(starts_at,ends_at,capacity) VALUES($1,$2,$3) RETURNING *",
      [v.starts_at, v.ends_at, v.capacity],
    );
    await alert(
      { query },
      "collection_schedule_added",
      "collection_slot",
      s.id,
    );
    res.status(201).json(s);
  }),
);
R.get(
  "/doctor/crm",
  roles("owner", "doctor", "physio"),
  A(async (req, res) => {
    const did =
      req.user.role === "owner"
        ? id.parse(req.query.doctor_id)
        : (await doctorId(req.user)) || 0;
    const day = date.parse(req.query.date || dayIST());
    const [doctor] = await query(
      "SELECT id,name,specialization,consultation_fee_paise,can_edit_fee FROM doctors WHERE id=$1",
      [did],
    );
    const [stats] = await query(
      "SELECT count(*) AS appointments,count(*) FILTER(WHERE a.status='completed') AS completed,count(*) FILTER(WHERE a.status IN ('confirmed','arrived','in_consultation')) AS pending FROM appointments a JOIN doctor_slots s ON s.id=a.slot_id WHERE s.doctor_id=$1 AND (s.starts_at AT TIME ZONE 'Asia/Kolkata')::date=$2",
      [did, day],
    );
    const [moneyRow] = await query(
      "SELECT COALESCE(sum(CASE WHEN p.kind='refund' THEN -p.amount_paise ELSE p.amount_paise END),0) AS received_paise FROM payments p JOIN invoices i ON i.id=p.invoice_id WHERE i.doctor_id=$1 AND (p.created_at AT TIME ZONE 'Asia/Kolkata')::date=$2",
      [did, day],
    );
    const referrals = await query(
      "SELECT r.*,p.name AS patient_name FROM referrals r JOIN patients p ON p.id=r.patient_id WHERE r.doctor_id=$1 AND (r.created_at AT TIME ZONE 'Asia/Kolkata')::date=$2 ORDER BY r.id DESC",
      [did, day],
    );
    const schedule = await query(
      "SELECT s.*,a.id AS appointment_id,a.status,a.reason,p.name AS patient_name,t.number AS token_number FROM doctor_slots s LEFT JOIN appointments a ON a.slot_id=s.id AND a.status NOT IN ('cancelled','no_show') LEFT JOIN patients p ON p.id=a.patient_id LEFT JOIN queue_tokens t ON t.appointment_id=a.id WHERE s.doctor_id=$1 AND (s.starts_at AT TIME ZONE 'Asia/Kolkata')::date=$2 ORDER BY s.starts_at",
      [did, day],
    );
    res.json({
      doctor,
      stats: { ...stats, ...moneyRow, referrals: referrals.length },
      schedule,
      referrals,
    });
  }),
);
R.patch(
  "/doctors/:id/fee",
  roles("owner", "doctor", "physio"),
  A(async (req, res) => {
    const did = id.parse(req.params.id),
      v = z.object({ consultation_fee_paise: money }).parse(req.body);
    const [d] = await query("SELECT * FROM doctors WHERE id=$1", [did]);
    if (!d) fail(404, "Doctor not found.");
    if (
      req.user.role !== "owner" &&
      (Number(d.user_id) !== Number(req.user.id) || !d.can_edit_fee)
    )
      fail(403, "The admin has not enabled fee editing for this account.");
    await query("UPDATE doctors SET consultation_fee_paise=$1 WHERE id=$2", [
      v.consultation_fee_paise,
      did,
    ]);
    await alert({ query }, "fee_changed", "doctor", did);
    await audit({ query }, req.user, "fee_changed", "doctor", did);
    res.json({ ok: true });
  }),
);
R.post(
  "/referrals",
  roles("doctor", "physio"),
  A(async (req, res) => {
    const v = z
      .object({
        patient_id: id,
        service: z.enum([
          "consultation",
          "lab",
          "pharmacy",
          "physio",
          "external",
        ]),
        destination: text,
        notes: note,
      })
      .parse(req.body);
    if (!(await canAccessPatient(req.user, v.patient_id)))
      fail(403, "Patient is outside your assigned work.");
    const [r] = await query(
      "INSERT INTO referrals(patient_id,doctor_id,service,destination,notes) VALUES($1,$2,$3,$4,$5) RETURNING *",
      [
        v.patient_id,
        await doctorId(req.user),
        v.service,
        v.destination,
        v.notes,
      ],
    );
    await alert({ query }, "referral_created", "referral", r.id);
    res.status(201).json(r);
  }),
);
R.get(
  "/purchases",
  roles("owner", "inventory", "pharmacy", "accountant"),
  A(async (req, res) => {
    const bills = await query(
      "SELECT b.*,s.name AS supplier_name,d.filename FROM purchase_balances b JOIN suppliers s ON s.id=b.supplier_id JOIN documents d ON d.id=b.document_id ORDER BY b.id DESC LIMIT 200",
    );
    for (const b of bills) {
      b.lines = await query(
        "SELECT l.*,i.name FROM purchase_bill_lines l JOIN inventory_items i ON i.id=l.item_id WHERE purchase_bill_id=$1",
        [b.id],
      );
      b.payments = await query(
        "SELECT * FROM supplier_payments WHERE purchase_bill_id=$1 ORDER BY id",
        [b.id],
      );
    }
    res.json(bills);
  }),
);
R.post(
  "/purchases",
  roles("owner", "pharmacy", "inventory"),
  A(async (req, res) => {
    const v = z
      .object({
        supplier_id: id,
        bill_number: text,
        bill_date: date,
        due_date: date,
        document_id: id,
        lines: z
          .array(
            z.object({
              item_id: id,
              batch_no: text,
              expires_on: date,
              quantity: z.number().int().min(1).max(100000),
              cost_price_paise: money,
              selling_price_paise: money,
            }),
          )
          .min(1)
          .max(100),
      })
      .parse(req.body);
    if (v.bill_date > dayIST() || v.due_date < v.bill_date)
      fail(400, "Check the bill and due dates.");
    if (v.lines.some((l) => l.expires_on < dayIST()))
      fail(400, "Cannot receive expired stock.");
    const total = v.lines.reduce(
      (s, l) => s + l.quantity * l.cost_price_paise,
      0,
    );
    if (!Number.isSafeInteger(total) || total <= 0 || total > 10000000000)
      fail(400, "Invalid purchase total.");
    const result = await transaction(async (db) => {
      const [doc] = await db.query(
        "SELECT id FROM documents WHERE id=$1 AND purpose='supplier_bill'",
        [v.document_id],
      );
      if (!doc)
        fail(400, "Upload the supplier invoice before receiving stock.");
      const [b] = await db.query(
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
      for (const l of [...v.lines].sort((a, b) => a.item_id - b.item_id)) {
        if (
          !(
            await db.query(
              "SELECT id FROM inventory_items WHERE id=$1 AND active=true FOR UPDATE",
              [l.item_id],
            )
          ).length
        )
          fail(400, "Choose an active inventory item.");
        await db.query(
          "INSERT INTO purchase_bill_lines(purchase_bill_id,item_id,batch_no,quantity,expires_on,cost_price_paise,selling_price_paise) VALUES($1,$2,$3,$4,$5,$6,$7)",
          [
            b.id,
            l.item_id,
            l.batch_no,
            l.quantity,
            l.expires_on,
            l.cost_price_paise,
            l.selling_price_paise,
          ],
        );
        let [batch] = await db.query(
          "SELECT * FROM inventory_batches WHERE item_id=$1 AND batch_no=$2 FOR UPDATE",
          [l.item_id, l.batch_no],
        );
        if (batch) {
          if (
            batch.expires_on !== l.expires_on ||
            Number(batch.cost_price_paise) !== l.cost_price_paise ||
            Number(batch.selling_price_paise ?? l.selling_price_paise) !==
              l.selling_price_paise
          )
            fail(
              409,
              "An existing batch has different expiry or pricing. Use the correct batch identifier.",
            );
          await db.query(
            "UPDATE inventory_batches SET quantity=quantity+$1 WHERE id=$2",
            [l.quantity, batch.id],
          );
        } else
          [batch] = await db.query(
            "INSERT INTO inventory_batches(item_id,supplier_id,batch_no,expires_on,quantity,cost_price_paise,selling_price_paise,purchase_bill_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *",
            [
              l.item_id,
              v.supplier_id,
              l.batch_no,
              l.expires_on,
              l.quantity,
              l.cost_price_paise,
              l.selling_price_paise,
              b.id,
            ],
          );
        await db.query(
          "UPDATE inventory_items SET selling_price_paise=$1 WHERE id=$2",
          [l.selling_price_paise, l.item_id],
        );
        await db.query(
          "INSERT INTO stock_movements(batch_id,quantity,kind,reason,created_by) VALUES($1,$2,'receive',$3,$4)",
          [
            batch.id,
            l.quantity,
            "Supplier bill " + v.bill_number + " (#" + b.id + ")",
            req.user.id,
          ],
        );
      }
      await alert(db, "purchase_received", "purchase", b.id);
      await audit(db, req.user, "receive_bill", "purchase", b.id);
      return b;
    });
    res.status(201).json(result);
  }),
);
R.post(
  "/purchases/:id/payments",
  roles("owner", "accountant"),
  A(async (req, res) => {
    const v = z
        .object({
          amount_paise: money.refine((n) => n > 0),
          method: z.enum(["cash", "upi", "bank", "card"]),
          reference: z.string().trim().max(100).default(""),
          idempotency_key: z.string().uuid(),
        })
        .parse(req.body),
      bid = id.parse(req.params.id);
    if (Number.isNaN(v.expected_total_paise))
      fail(400, "Invalid expected bill total.");
    if (v.method !== "cash" && !v.reference.trim())
      fail(400, "Enter the settled payment reference.");
    const p = await transaction(async (db) => {
      if (
        !(
          await db.query(
            "SELECT id FROM purchase_bills WHERE id=$1 FOR UPDATE",
            [bid],
          )
        ).length
      )
        fail(404, "Supplier bill not found.");
      const [old] = await db.query(
        "SELECT * FROM supplier_payments WHERE idempotency_key=$1",
        [v.idempotency_key],
      );
      if (old) {
        if (
          Number(old.purchase_bill_id) !== bid ||
          Number(old.amount_paise) !== v.amount_paise ||
          old.method !== v.method ||
          old.reference !== v.reference
        )
          fail(409, "Payment key already used.");
        return old;
      }
      const [b] = await db.query(
        "SELECT balance_paise FROM purchase_balances WHERE id=$1",
        [bid],
      );
      if (v.amount_paise > Number(b.balance_paise))
        fail(409, "Payment exceeds supplier balance.");
      const [r] = await db.query(
        "INSERT INTO supplier_payments(purchase_bill_id,amount_paise,method,reference,idempotency_key,created_by) VALUES($1,$2,$3,$4,$5,$6) RETURNING *",
        [
          bid,
          v.amount_paise,
          v.method,
          v.reference,
          v.idempotency_key,
          req.user.id,
        ],
      );
      await alert(db, "supplier_paid", "purchase", bid);
      await audit(db, req.user, "supplier_payment", "purchase", bid);
      return r;
    });
    res.status(201).json(p);
  }),
);
R.get(
  "/pharmacy/orders",
  roles("owner", "pharmacy"),
  A(async (req, res) => {
    const orders = await query(
      "SELECT o.*,p.name AS patient_name,p.phone,i.total_paise,i.balance_paise FROM pharmacy_orders o JOIN patients p ON p.id=o.patient_id LEFT JOIN invoice_balances i ON i.id=o.invoice_id ORDER BY o.id DESC LIMIT 200",
    );
    for (const o of orders)
      o.items = await query(
        "SELECT oi.*,i.name,i.prescription_required,i.sellable_stock FROM pharmacy_order_items oi JOIN inventory_summary i ON i.id=oi.item_id WHERE oi.order_id=$1",
        [o.id],
      );
    res.json(orders);
  }),
);
R.post(
  "/pharmacy/orders/:id/action",
  roles("owner", "pharmacy"),
  A(async (req, res) => {
    const v = z
      .object({
        action: z.enum([
          "accept",
          "reject",
          "packing",
          "out_for_delivery",
          "delivered",
          "ready_for_pickup",
          "collected",
        ]),
        note: z.string().trim().min(3).max(1000),
        prescription_verified: z.boolean().default(false),
        tracking_reference: z.string().max(200).default(""),
      })
      .parse(req.body);
    const result = await transaction(async (db) => {
      const [o] = await db.query(
        "SELECT * FROM pharmacy_orders WHERE id=$1 FOR UPDATE",
        [id.parse(req.params.id)],
      );
      if (!o) fail(404, "Order not found.");
      const transitions = {
        requested: ["accept", "reject"],
        accepted: ["packing"],
        packing:
          o.delivery_mode === "delivery"
            ? ["out_for_delivery"]
            : ["ready_for_pickup"],
        out_for_delivery: ["delivered"],
        ready_for_pickup: ["collected"],
      };
      if (!transitions[o.status]?.includes(v.action))
        fail(409, "This order action is not available.");
      let invoiceId = o.invoice_id;
      if (v.action === "accept") {
        const items = await db.query(
          "SELECT item_id,quantity FROM pharmacy_order_items WHERE order_id=$1",
          [o.id],
        );
        if (o.prescription_document_id && !v.prescription_verified)
          fail(
            400,
            "Review the uploaded prescription and confirm it is valid before accepting.",
          );
        const i = await dispense(db, req.user, {
          patient_id: Number(o.patient_id),
          prescription_id: o.prescription_id ? Number(o.prescription_id) : null,
          referrer_id: o.referrer_id,
          items: items.map((i) => ({
            item_id: Number(i.item_id),
            quantity: i.quantity,
          })),
          external_prescription_verified: Boolean(
            o.prescription_document_id && v.prescription_verified,
          ),
        });
        invoiceId = i.id;
      }
      if (!["accept", "reject"].includes(v.action)) {
        const [i] = await db.query(
          "SELECT balance_paise,voided_at FROM invoice_balances WHERE id=$1",
          [invoiceId],
        );
        if (!i || i.voided_at || Number(i.balance_paise) > 0)
          fail(409, "Full payment is required before packing or delivery.");
      }
      const status =
        v.action === "accept"
          ? "accepted"
          : v.action === "reject"
            ? "rejected"
            : v.action;
      await db.query(
        "UPDATE pharmacy_orders SET status=$1,invoice_id=$2,verified_by=COALESCE(verified_by,$3),review_note=$4,tracking_reference=$5,updated_at=now() WHERE id=$6",
        [status, invoiceId, req.user.id, v.note, v.tracking_reference, o.id],
      );
      const codes = {
        accepted: "pharmacy_order_accepted",
        rejected: "pharmacy_order_rejected",
        packing: "pharmacy_packing",
        out_for_delivery: "pharmacy_dispatched",
        delivered: "pharmacy_delivered",
        ready_for_pickup: "pharmacy_pickup",
        collected: "pharmacy_collected",
      };
      await alert(db, codes[status], "order", o.id);
      await notifyPatient(
        db,
        o.patient_id,
        "order_update",
        [String(o.id), status.replaceAll("_", " "), portalLink("orders")],
        `order:${o.id}:${status}`,
      );
      await audit(db, req.user, status, "pharmacy_order", o.id);
      return { id: o.id, invoice_id: invoiceId, status };
    });
    res.json(result);
  }),
);
R.post(
  "/pharmacy/doctor-sale",
  roles("owner", "pharmacy"),
  A(async (req, res) => {
    const v = z
      .object({
        patient_id: id,
        buyer_doctor_id: id,
        referrer_id: id.nullable().optional(),
        prescription_id: id.nullable().optional(),
        items: z
          .array(
            z.object({
              item_id: id,
              quantity: z.number().int().min(1).max(1000),
            }),
          )
          .min(1)
          .max(100),
      })
      .parse(req.body);
    const result = await transaction(async (db) => {
      if (
        !(
          await db.query("SELECT id FROM doctors WHERE id=$1 AND active=true", [
            v.buyer_doctor_id,
          ])
        ).length
      )
        fail(400, "Choose a verified doctor profile.");
      const i = await dispense(db, req.user, { ...v, doctor_buyer: true });
      await db.query("UPDATE invoices SET buyer_doctor_id=$1 WHERE id=$2", [
        v.buyer_doctor_id,
        i.id,
      ]);
      await alert(db, "doctor_discount", "invoice", i.id);
      return i;
    });
    res.status(201).json(result);
  }),
);
R.get(
  "/refreshments",
  roles("owner", "receptionist"),
  A(async (req, res) =>
    res.json(
      await query("SELECT * FROM refreshments WHERE active=true ORDER BY name"),
    ),
  ),
);
R.get(
  "/refreshments/overview",
  roles("owner"),
  A(async (req, res) => {
    const to = date.parse(req.query.to || dayIST());
    const from = date.parse(req.query.from || to.slice(0, 8) + "01");
    if (from > to) fail(400, "Invalid date range.");
    // Sold units come from recorded line quantities. Revenue uses the price at sale.
    const [report] = await query(
      `WITH period AS (
         SELECT ($1::date::timestamp AT TIME ZONE 'Asia/Kolkata') AS starts,
                (($2::date + 1)::timestamp AT TIME ZONE 'Asia/Kolkata') AS ends
       ), sales AS (
         SELECT i.id, i.total_paise FROM invoices i CROSS JOIN period p
         WHERE i.kind='refreshment' AND i.voided_at IS NULL
           AND i.created_at >= p.starts AND i.created_at < p.ends
       ), quantities AS (
         SELECT r.refreshment_id, SUM(r.quantity) AS units_sold
         FROM refreshment_sale_items r JOIN sales s ON s.id=r.invoice_id
         GROUP BY r.refreshment_id
       ), inventory AS (
         SELECT r.*, COALESCE(q.units_sold, 0) AS units_sold
         FROM refreshments r LEFT JOIN quantities q ON q.refreshment_id=r.id
       ), cashflow AS (
         SELECT COALESCE(SUM(t.amount_paise) FILTER (WHERE t.kind='payment'), 0) AS collected_paise,
                COALESCE(SUM(t.amount_paise) FILTER (WHERE t.kind='refund'), 0) AS refunded_paise
         FROM payments t JOIN invoices i ON i.id=t.invoice_id CROSS JOIN period p
         WHERE i.kind='refreshment' AND t.created_at >= p.starts AND t.created_at < p.ends
       )
       SELECT COALESCE((SELECT json_agg(r ORDER BY r.active DESC, r.name, r.id) FROM inventory r), '[]'::json) AS products,
              (SELECT COUNT(*) FROM sales) AS sale_count,
              (SELECT COALESCE(SUM(total_paise), 0) FROM sales)::bigint AS gross_sales_paise,
              (SELECT COALESCE(SUM(units_sold), 0) FROM quantities)::bigint AS units_sold,
              (SELECT COALESCE(SUM(stock), 0) FROM inventory WHERE active)::bigint AS stock_on_hand,
              cashflow.collected_paise::bigint, cashflow.refunded_paise::bigint
       FROM cashflow`,
      [from, to],
    );
    res.json({ from, to, ...report });
  }),
);
R.post(
  "/refreshments/sales",
  roles("receptionist"),
  A(async (req, res) => {
    const v = z
      .object({
        items: z
          .array(z.object({ id, quantity: z.number().int().min(1).max(100) }))
          .min(1)
          .max(50),
        patient_id: id.nullable().optional(),
        method: z.enum(["cash", "upi", "card", "bank"]),
        reference: z.string().max(100).default(""),
        idempotency_key: z.string().uuid(),
        expected_total_paise: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
      })
      .parse(req.body);
    if (new Set(v.items.map((i) => i.id)).size !== v.items.length)
      fail(400, "Add each refreshment once.");
    if (Number.isNaN(v.expected_total_paise))
      fail(400, "Invalid expected bill total.");
    if (v.method !== "cash" && !v.reference.trim())
      fail(400, "Enter the settled payment reference.");
    const result = await transaction(async (db) => {
      const [old] = await db.query(
        "SELECT invoice_id FROM payments WHERE idempotency_key=$1",
        [v.idempotency_key],
      );
      if (old) fail(409, "This sale was already recorded. Check Billing.");
      const [request] = await db.query(
        "INSERT INTO refreshment_sale_requests(request_key) VALUES($1) ON CONFLICT DO NOTHING RETURNING request_key",
        [v.idempotency_key],
      );
      if (!request) fail(409, "This sale was already recorded. Check Billing.");
      const lines = [];
      for (const line of [...v.items].sort((a, b) => a.id - b.id)) {
        const [r] = await db.query(
          "SELECT * FROM refreshments WHERE id=$1 AND active=true FOR UPDATE",
          [line.id],
        );
        if (!r) fail(409, `Refreshment #${line.id} is unavailable. Reload the catalog and review the bill.`);
        if (r.stock < line.quantity)
          fail(409, `Only ${r.stock} unit(s) of ${r.name} are available. Reload the catalog and adjust the bill.`);
        await db.query("UPDATE refreshments SET stock=stock-$1 WHERE id=$2", [
          line.quantity,
          r.id,
        ]);
        lines.push({
          description: r.name,
          quantity: line.quantity,
          unit_price_paise: Number(r.price_paise),
        });
      }
      const invoice = await createInvoice(db, req.user, {
        patient_id: v.patient_id || null,
        kind: "refreshment",
        items: lines,
      });
      if (v.expected_total_paise !== undefined && Number(invoice.total_paise) !== v.expected_total_paise)
        fail(409, "The sale total changed. Close this confirmation, refresh the counter, and review the new total.");
      await db.query(
        "UPDATE refreshment_sale_requests SET invoice_id=$2 WHERE request_key=$1",
        [v.idempotency_key, invoice.id],
      );
      for (const i of v.items)
        await db.query(
          "INSERT INTO refreshment_sale_items(invoice_id,refreshment_id,quantity) VALUES($1,$2,$3)",
          [invoice.id, i.id, i.quantity],
        );
      if (Number(invoice.total_paise) > 0)
        await recordPayment(db, req.user, invoice.id, {
          amount_paise: Number(invoice.total_paise),
          kind: "payment",
          method: v.method,
          reference: v.reference.trim(),
          idempotency_key: v.idempotency_key,
        });
      await alert(db, "refreshment_sold", "invoice", invoice.id);
      return invoice;
    });
    res.status(201).json(result);
  }),
);
R.get(
  "/ops/expenses",
  roles("owner", "accountant"),
  A(async (req, res) =>
    res.json(
      await query(
        "SELECT * FROM expenses ORDER BY expense_date DESC,id DESC LIMIT 300",
      ),
    ),
  ),
);
R.post(
  "/ops/expenses",
  roles("owner", "accountant"),
  A(async (req, res) => {
    const v = z
      .object({
        category: text,
        description: text,
        amount_paise: money.refine((n) => n > 0),
        expense_date: date,
        reference: z.string().max(150).default(""),
      })
      .parse(req.body);
    const [e] = await query(
      "INSERT INTO expenses(category,description,amount_paise,expense_date,reference,created_by) VALUES($1,$2,$3,$4,$5,$6) RETURNING *",
      [
        v.category,
        v.description,
        v.amount_paise,
        v.expense_date,
        v.reference,
        req.user.id,
      ],
    );
    await alert({ query }, "expense_recorded", "expense", e.id);
    res.status(201).json(e);
  }),
);
R.get(
  "/ops/analytics",
  roles("owner", "accountant"),
  A(async (req, res) => {
    const from = date.parse(
        req.query.from || dayIST(new Date(Date.now() - 29 * 86400000)),
      ),
      to = date.parse(req.query.to || dayIST());
    if (from > to) fail(400, "Invalid date range.");
    const sales = await query(
      "SELECT i.kind,COALESCE(sum(CASE WHEN p.kind='refund' THEN -p.amount_paise ELSE p.amount_paise END),0) AS received_paise,COALESCE(sum(p.amount_paise) FILTER (WHERE p.kind='payment'),0) AS collected_paise,count(*) AS transactions FROM payments p JOIN invoices i ON i.id=p.invoice_id WHERE (p.created_at AT TIME ZONE 'Asia/Kolkata')::date BETWEEN $1 AND $2 GROUP BY i.kind ORDER BY i.kind",
      [from, to],
    );
    const trend = await query(
      "SELECT (p.created_at AT TIME ZONE 'Asia/Kolkata')::date AS day,sum(CASE WHEN p.kind='refund' THEN -p.amount_paise ELSE p.amount_paise END) AS received_paise FROM payments p WHERE (p.created_at AT TIME ZONE 'Asia/Kolkata')::date BETWEEN $1 AND $2 GROUP BY day ORDER BY day",
      [from, to],
    );
    const [expenses] = await query(
      "SELECT COALESCE(sum(amount_paise),0) AS total FROM expenses WHERE expense_date BETWEEN $1 AND $2",
      [from, to],
    );
    const [suppliers] = await query(
      "SELECT COALESCE(sum(balance_paise),0) AS outstanding FROM purchase_balances",
    );
    const [receivable] = await query(
      "SELECT COALESCE(sum(balance_paise),0) AS outstanding FROM invoice_balances WHERE voided_at IS NULL",
    );
    const [purchases] = await query(
      "SELECT COALESCE(sum(amount_paise),0) AS paid FROM supplier_payments WHERE (created_at AT TIME ZONE 'Asia/Kolkata')::date BETWEEN $1 AND $2",
      [from, to],
    );
    const [stock] = await query(
      "SELECT COALESCE(sum(quantity*cost_price_paise),0) AS cost_paise FROM inventory_batches",
    );
    const doctors = await query(
      "SELECT d.id,d.name,(SELECT count(*) FROM appointments a JOIN doctor_slots s ON s.id=a.slot_id WHERE s.doctor_id=d.id AND a.status='completed' AND (s.starts_at AT TIME ZONE 'Asia/Kolkata')::date BETWEEN $1 AND $2) AS completed,(SELECT count(*) FROM referrals r WHERE r.doctor_id=d.id AND (r.created_at AT TIME ZONE 'Asia/Kolkata')::date BETWEEN $1 AND $2) AS referrals,COALESCE((SELECT sum(CASE WHEN p.kind='refund' THEN -p.amount_paise ELSE p.amount_paise END) FROM payments p JOIN invoices i ON i.id=p.invoice_id WHERE i.doctor_id=d.id AND (p.created_at AT TIME ZONE 'Asia/Kolkata')::date BETWEEN $1 AND $2),0) AS received_paise FROM doctors d WHERE d.active=true ORDER BY d.name",
      [from, to],
    );
    const buyers = await query(
      "SELECT d.name,count(i.id) AS invoices,COALESCE(sum(i.discount_paise),0) AS discount_paise,COALESCE(sum(i.total_paise),0) AS billed_paise FROM invoices i JOIN doctors d ON d.id=i.buyer_doctor_id WHERE (i.created_at AT TIME ZONE 'Asia/Kolkata')::date BETWEEN $1 AND $2 GROUP BY d.id",
      [from, to],
    );
    res.json({
      from,
      to,
      sales,
      trend,
      expenses_paise: Number(expenses.total),
      supplier_outstanding_paise: Number(suppliers.outstanding),
      receivable_paise: Number(receivable.outstanding),
      supplier_paid_paise: Number(purchases.paid),
      stock_cost_paise: Number(stock.cost_paise),
      doctors,
      buyers,
    });
  }),
);
