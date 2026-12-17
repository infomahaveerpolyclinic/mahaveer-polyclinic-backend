import { isQaFixture, isQaPatient, qaFixturePattern } from "./qa-catalog.js";
import express from "express";
import { randomInt } from "node:crypto";
import { query, transaction } from "./db.js";
import {
  asyncRoute as A,
  roles,
  fail,
  token,
  hash,
  csrfFor,
  cookieOptions,
  hashPassword,
  verifyPassword,
  audit,
} from "./security.js";
import {
  z,
  id,
  text,
  note,
  money,
  phone,
  dob,
  date,
  gender,
} from "./validation.js";
import { consumeLimit } from "./limits.js";
import { sendTemplate, whatsappReady } from "./whatsapp.js";
import { alert, notifyPatient, portalLink } from "./events.js";
import { bookVisit, voidUnpaidVisit } from "./clinic.js";
import { createLabOrder } from "./lab-service.js";
export const patientRoutes = express.Router();
const R = patientRoutes,
  patient = roles("patient");
const pid = (req) => {
  if (!req.user?.patient_id) fail(403, "A linked patient profile is required.");
  return Number(req.user.patient_id);
};
async function loginSession(user, res) {
  const t = token();
  await query(
    "INSERT INTO sessions(token_hash,user_id,expires_at) VALUES($1,$2,now()+interval '8 hours')",
    [hash(t), user.id],
  );
  await query("UPDATE users SET last_login_at=now() WHERE id=$1", [user.id]);
  res.cookie("mpc_session", t, cookieOptions()).json({
    user: {
      id: user.id,
      name: user.name,
      email: user.email,
      role: "patient",
      last_login_at: user.last_login_at,
    },
    csrfToken: csrfFor(t),
  });
}
R.post(
  "/patient/auth/otp",
  A(async (req, res) => {
    const v = z.object({ phone, consent: z.literal(true) }).parse(req.body);
    if (
      !(await consumeLimit("otp-phone:" + v.phone, 4, 30)) ||
      !(await consumeLimit("otp-ip:" + req.ip, 12, 60))
    )
      fail(429, "Too many verification requests. Please try again later.");
    if (!whatsappReady())
      fail(
        503,
        "Online phone verification is not available yet. Please contact reception to register.",
      );
    const challenge = token(),
      code = String(randomInt(100000, 1000000));
    await query(
      "INSERT INTO otp_challenges(id,phone,code_hash,expires_at) VALUES($1,$2,$3,now()+interval '5 minutes')",
      [challenge, v.phone, hash(challenge + code)],
    );
    try {
      await sendTemplate(v.phone, "auth_otp", [code]);
    } catch (e) {
      await query("DELETE FROM otp_challenges WHERE id=$1", [challenge]);
      fail(
        503,
        "Verification could not be sent. Please try again later or contact reception.",
      );
    }
    res.json({ challenge_id: challenge, expires_in: 300 });
  }),
);
async function verifyOTP(v) {
  const [c] = await query(
    "UPDATE otp_challenges SET attempts=attempts+1 WHERE id=$1 AND phone=$2 AND consumed_at IS NULL AND expires_at>now() AND attempts<5 RETURNING *",
    [v.challenge_id, v.phone],
  );
  if (!c || c.code_hash !== hash(v.challenge_id + v.code))
    fail(400, "Incorrect or expired verification code.");
}
R.post(
  "/patient/auth/register",
  A(async (req, res) => {
    const v = z
      .object({
        name: text,
        phone,
        date_of_birth: dob,
        gender,
        email: z.string().email().toLowerCase(),
        password: z.string().min(12).max(200),
        challenge_id: z.string().length(64),
        code: z.string().regex(/^\d{6}$/),
        consent: z.literal(true),
        whatsapp_consent: z.boolean(),
        utm: z.record(z.string().max(120)).default({}),
      })
      .parse(req.body);
    await verifyOTP(v);
    const user = await transaction(async (db) => {
      const used = await db.query(
        "UPDATE otp_challenges SET consumed_at=now() WHERE id=$1 AND consumed_at IS NULL AND expires_at>now() RETURNING id",
        [v.challenge_id],
      );
      if (!used.length) fail(409, "Verification code was already used.");
      const [u] = await db.query(
        "INSERT INTO users(name,email,password_hash,role,must_change_password) VALUES($1,$2,$3,'patient',false) RETURNING *",
        [v.name, v.email, hashPassword(v.password)],
      );
      let [p] = await db.query(
        "SELECT * FROM patients WHERE phone=$1 AND lower(name)=lower($2) AND date_of_birth=$3 FOR UPDATE",
        [v.phone, v.name, v.date_of_birth],
      );
      if (p?.user_id)
        fail(
          409,
          "This patient already has an account. Sign in or reset your password.",
        );
      const utm = Object.fromEntries(
        Object.entries(v.utm).filter(([k]) =>
          [
            "utm_source",
            "utm_medium",
            "utm_campaign",
            "utm_term",
            "utm_content",
          ].includes(k),
        ),
      );
      if (p)
        await db.query(
          "UPDATE patients SET user_id=$1,email=$2,phone_verified_at=now(),whatsapp_consent=$3,whatsapp_consent_at=CASE WHEN $3 THEN now() END WHERE id=$4",
          [u.id, v.email, v.whatsapp_consent, p.id],
        );
      else
        [p] = await db.query(
          "INSERT INTO patients(name,phone,date_of_birth,gender,email,consent_at,user_id,phone_verified_at,whatsapp_consent,whatsapp_consent_at,utm) VALUES($1,$2,$3,$4,$5,now(),$6,now(),$7,CASE WHEN $7 THEN now() END,$8) RETURNING *",
          [
            v.name,
            v.phone,
            v.date_of_birth,
            v.gender,
            v.email,
            u.id,
            v.whatsapp_consent,
            JSON.stringify(utm),
          ],
        );
      await audit(db, u, "create", "patient", p.id);
      return u;
    });
    await loginSession(user, res);
  }),
);
R.post(
  "/patient/auth/login",
  A(async (req, res) => {
    const v = z
      .object({
        email: z.string().email().toLowerCase(),
        password: z.string().min(1).max(200),
      })
      .parse(req.body);
    if (
      !(await consumeLimit("patient-login:" + req.ip, 30, 15)) ||
      !(await consumeLimit("patient-login-email:" + v.email, 20, 15))
    )
      fail(429, "Too many sign-in attempts. Try later.");
    const [u] = await query(
      "SELECT * FROM users WHERE email=$1 AND role='patient' AND active=true",
      [v.email],
    );
    if (!u) {
      hashPassword(v.password);
      fail(401, "Email or password is incorrect.");
    }
    if (!verifyPassword(v.password, u.password_hash))
      fail(401, "Email or password is incorrect.");
    await loginSession(u, res);
  }),
);
R.post(
  "/patient/auth/reset",
  A(async (req, res) => {
    const v = z
      .object({
        phone,
        email: z.string().email().toLowerCase(),
        challenge_id: z.string().length(64),
        code: z.string().regex(/^\d{6}$/),
        password: z.string().min(12).max(200),
      })
      .parse(req.body);
    await verifyOTP(v);
    await transaction(async (db) => {
      const used = await db.query(
        "UPDATE otp_challenges SET consumed_at=now() WHERE id=$1 AND consumed_at IS NULL RETURNING id",
        [v.challenge_id],
      );
      if (!used.length) fail(400, "Verification code already used.");
      const [p] = await db.query(
        "SELECT p.user_id FROM patients p JOIN users u ON u.id=p.user_id WHERE p.phone=$1 AND u.email=$2 AND u.role='patient' AND u.active=true",
        [v.phone, v.email],
      );
      if (!p)
        fail(400, "Unable to reset this account. Check the supplied details.");
      await db.query("UPDATE users SET password_hash=$1 WHERE id=$2", [
        hashPassword(v.password),
        p.user_id,
      ]);
      await db.query("DELETE FROM sessions WHERE user_id=$1", [p.user_id]);
    });
    res.json({ ok: true });
  }),
);
R.get(
  "/patient/me",
  patient,
  A(async (req, res) => {
    const [p] = await query(
      "SELECT id,patient_no,name,phone,date_of_birth,gender,email,address,emergency_contact,whatsapp_consent FROM patients WHERE id=$1",
      [pid(req)],
    );
    res.json({ patient: p, user: req.user, csrfToken: req.csrf });
  }),
);
R.post(
  "/patient/logout",
  patient,
  A(async (req, res) => {
    await query("DELETE FROM sessions WHERE token_hash=$1", [
      hash(req.cookies.mpc_session),
    ]);
    res
      .clearCookie("mpc_session", cookieOptions({ clearing: true }))
      .json({ ok: true });
  }),
);
R.patch(
  "/patient/profile",
  patient,
  A(async (req, res) => {
    const v = z
      .object({
        address: note,
        emergency_contact: z.string().max(100),
        whatsapp_consent: z.boolean(),
      })
      .parse(req.body);
    await transaction(async (db) => {
      await db.query(
        "UPDATE patients SET address=$1,emergency_contact=$2,whatsapp_consent=$3,whatsapp_consent_at=CASE WHEN $3 THEN COALESCE(whatsapp_consent_at,now()) ELSE NULL END,updated_at=now() WHERE id=$4",
        [v.address, v.emergency_contact, v.whatsapp_consent, pid(req)],
      );
      if (!v.whatsapp_consent)
        await db.query(
          "UPDATE notification_outbox SET status='cancelled' WHERE patient_id=$1 AND status IN ('pending','blocked')",
          [pid(req)],
        );
      await audit(db, req.user, "update", "patient", pid(req));
    });
    res.json({ ok: true });
  }),
);
R.get(
  "/patient/appointments",
  patient,
  A(async (req, res) => {
    res.json(
      await query(
        "SELECT a.id,a.appointment_no,a.reason,a.status,a.hold_expires_at,a.service,s.starts_at,d.name AS doctor_name,d.specialization,i.id AS invoice_id,i.total_paise,i.balance_paise,t.number AS token_number,t.service_date,t.status AS token_status,(SELECT count(*) FROM queue_tokens q WHERE q.doctor_id=t.doctor_id AND q.service_date=t.service_date AND q.status IN ('waiting','called','serving') AND (q.scheduled_at<t.scheduled_at OR (q.scheduled_at=t.scheduled_at AND q.number<t.number))) AS tokens_ahead FROM appointments a JOIN doctor_slots s ON s.id=a.slot_id JOIN doctors d ON d.id=s.doctor_id LEFT JOIN invoice_balances i ON i.appointment_id=a.id LEFT JOIN queue_tokens t ON t.appointment_id=a.id WHERE a.patient_id=$1 ORDER BY s.starts_at DESC LIMIT 100",
        [pid(req)],
      ),
    );
  }),
);
R.post(
  "/patient/appointments",
  patient,
  A(async (req, res) => {
    const v = z
      .object({
        slot_id: id,
        reason: text,
        referral_note: z.string().max(500).default(""),
      })
      .parse(req.body);
    res
      .status(201)
      .json(await transaction((db) => bookVisit(db, req.user, v, "website")));
  }),
);
R.post(
  "/patient/appointments/:id/cancel",
  patient,
  A(async (req, res) => {
    await transaction(async (db) => {
      const [a] = await db.query(
        "SELECT a.*,i.id AS invoice_id FROM appointments a JOIN invoices i ON i.appointment_id=a.id WHERE a.id=$1 AND a.patient_id=$2",
        [id.parse(req.params.id), pid(req)],
      );
      if (!a) fail(404, "Appointment not found.");
      await db.query("SELECT id FROM invoices WHERE id=$1 FOR UPDATE", [
        a.invoice_id,
      ]);
      const [b] = await db.query(
        "SELECT paid_paise FROM invoice_balances WHERE id=$1",
        [a.invoice_id],
      );
      if (Number(b.paid_paise) > 0)
        fail(
          409,
          "Contact reception to cancel a paid visit and arrange any refund.",
        );
      if (a.status !== "requested")
        fail(409, "This appointment cannot be cancelled online.");
      await db.query("UPDATE appointments SET status='cancelled' WHERE id=$1", [
        a.id,
      ]);
      await voidUnpaidVisit(db, a.id, "Cancelled by patient");
      await alert(db, "appointment_cancelled", "appointment", a.id);
    });
    res.json({ ok: true });
  }),
);
R.get(
  "/patient/bills",
  patient,
  A(async (req, res) =>
    res.json(
      await query(
        "SELECT * FROM invoice_balances WHERE patient_id=$1 ORDER BY id DESC LIMIT 100",
        [pid(req)],
      ),
    ),
  ),
);
R.get(
  "/patient/bills/:id",
  patient,
  A(async (req, res) => {
    const [invoice] = await query(
      "SELECT v.*,(SELECT seller_snapshot FROM invoices WHERE id=v.id) AS seller FROM invoice_balances v WHERE v.id=$1 AND v.patient_id=$2",
      [id.parse(req.params.id), pid(req)],
    );
    if (!invoice) fail(404, "Bill not found.");
    const items = await query(
      "SELECT l.id,l.description,l.quantity,l.unit_price_paise,l.tax_bps,l.line_total_paise,l.hsn_code,l.mrp_paise,b.expires_on FROM invoice_items l LEFT JOIN inventory_batches b ON b.id=l.batch_id WHERE l.invoice_id=$1 ORDER BY l.id",
      [invoice.id],
    );
    const payments = await query(
      "SELECT amount_paise,kind,method,reference,created_at FROM payments WHERE invoice_id=$1 ORDER BY id",
      [invoice.id],
    );
    res.json({ invoice, items, payments });
  }),
);
R.post(
  "/patient/bills/:id/submit-payment",
  patient,
  A(async (req, res) => {
    const v = z
      .object({
        reference: z
          .string()
          .trim()
          .min(6)
          .max(100)
          .regex(/^[A-Za-z0-9_-]+$/),
        amount_paise: money.refine((n) => n > 0),
      })
      .parse(req.body);
    const [i] = await query(
      "SELECT v.*,(SELECT seller_snapshot FROM invoices WHERE id=v.id) AS seller FROM invoice_balances v WHERE v.id=$1 AND v.patient_id=$2",
      [id.parse(req.params.id), pid(req)],
    );
    if (!i || i.voided_at) fail(404, "Active invoice not found.");
    if (v.amount_paise > Number(i.balance_paise))
      fail(400, "Amount exceeds the outstanding balance.");
    const [r] = await query(
      "INSERT INTO payment_submissions(invoice_id,patient_id,reference,amount_paise) VALUES($1,$2,$3,$4) RETURNING id,status",
      [i.id, pid(req), v.reference, v.amount_paise],
    );
    await alert({ query }, "payment_submitted", "submission", r.id);
    res.status(201).json(r);
  }),
);
R.post(
  "/patient/bills/:id/razorpay-order",
  patient,
  A(async (req, res) => {
    if (!process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET)
      fail(
        503,
        "Online card payments are not configured. Use the clinic payment option.",
      );
    const [i] = await query(
      "SELECT v.*,(SELECT seller_snapshot FROM invoices WHERE id=v.id) AS seller FROM invoice_balances v WHERE v.id=$1 AND v.patient_id=$2",
      [id.parse(req.params.id), pid(req)],
    );
    if (!i || i.voided_at || Number(i.balance_paise) <= 0)
      fail(409, "No payment is due.");
    const r = await fetch("https://api.razorpay.com/v1/orders", {
      method: "POST",
      headers: {
        Authorization:
          "Basic " +
          Buffer.from(
            process.env.RAZORPAY_KEY_ID + ":" + process.env.RAZORPAY_KEY_SECRET,
          ).toString("base64"),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        amount: Number(i.balance_paise),
        currency: "INR",
        receipt: i.invoice_no,
      }),
      signal: AbortSignal.timeout(12000),
    });
    if (!r.ok) fail(502, "Payment provider is unavailable.");
    const order = await r.json();
    await query(
      "INSERT INTO payment_provider_orders(provider_order_id,invoice_id,amount_paise) VALUES($1,$2,$3)",
      [order.id, i.id, order.amount],
    );
    res.json({
      order_id: order.id,
      amount: order.amount,
      key: process.env.RAZORPAY_KEY_ID,
      currency: "INR",
    });
  }),
);
R.get(
  "/public/medicines",
  A(async (req, res) => {
    res.json(
      await query(
        "SELECT id,sku,name,generic_name,unit,category,manufacturer,pack,next_mrp AS mrp_paise,prescription_required,next_price AS selling_price_paise,next_tax AS tax_bps,available_stock AS sellable_stock,image_url,description,home_delivery,health_group FROM pharmacy_availability WHERE active AND web_published AND next_price>0 AND kind='medicine' AND sku !~* $1 AND name !~* $1 ORDER BY name",
        [qaFixturePattern],
      ),
    );
  }),
);
R.get(
  "/public/collection-slots",
  A(async (req, res) =>
    res.json(
      await query(
        "SELECT s.*,(s.capacity-(SELECT count(*) FROM lab_orders l WHERE l.collection_slot_id=s.id)) AS remaining FROM collection_slots s WHERE s.active=true AND s.starts_at>now() AND s.capacity>(SELECT count(*) FROM lab_orders l WHERE l.collection_slot_id=s.id) ORDER BY s.starts_at LIMIT 100",
      ),
    ),
  ),
);
R.get(
  "/patient/cart",
  patient,
  A(async (req, res) =>
    res.json(
      await query(
        `SELECT c.quantity,i.id,i.name,i.next_price AS selling_price_paise,i.next_tax AS tax_bps,i.home_delivery,i.pack,i.unit,i.image_url,i.prescription_required,
                CASE WHEN i.active AND i.web_published AND i.next_price>0 AND i.kind='medicine' THEN i.available_stock ELSE 0 END AS sellable_stock
         FROM patient_cart c JOIN pharmacy_availability i ON i.id=c.item_id
         WHERE c.patient_id=$1 AND ($2::boolean OR (i.sku !~* $3 AND i.name !~* $3)) ORDER BY i.name`,
        [pid(req), isQaPatient(req.user), qaFixturePattern],
      ),
    ),
  ),
);
async function requireCatalogMedicine(req, itemId, quantity = 0, read = query) {
  const [item] = await read(
    "SELECT sku,name,available_stock FROM pharmacy_availability WHERE id=$1 AND active AND web_published AND next_price>0 AND kind='medicine'",
    [itemId],
  );
  if (
    !item ||
    (!isQaPatient(req.user) &&
      (isQaFixture(item.sku) || isQaFixture(item.name)))
  )
    fail(404, "Medicine is unavailable.");
  if (quantity > Number(item.available_stock))
    fail(409, "Not enough available stock. Refresh your cart.");
}
R.put(
  "/patient/cart/:id",
  patient,
  A(async (req, res) => {
    const v = z
        .object({ quantity: z.number().int().min(0).max(100) })
        .parse(req.body),
      itemId = id.parse(req.params.id);
    await transaction(async (db) => {
      await db.query("SELECT id FROM patients WHERE id=$1 FOR UPDATE", [
        pid(req),
      ]);
      if (v.quantity === 0)
        await db.query(
          "DELETE FROM patient_cart WHERE patient_id=$1 AND item_id=$2",
          [pid(req), itemId],
        );
      else {
        await requireCatalogMedicine(req, itemId, v.quantity, db.query);
        await db.query(
          "INSERT INTO patient_cart(patient_id,item_id,quantity) VALUES($1,$2,$3) ON CONFLICT(patient_id,item_id) DO UPDATE SET quantity=EXCLUDED.quantity",
          [pid(req), itemId, v.quantity],
        );
      }
    });
    res.json({ ok: true });
  }),
);
R.get(
  "/patient/wishlist",
  patient,
  A(async (req, res) =>
    res.json(
      await query(
        `SELECT i.id,i.name,i.generic_name,i.image_url,i.next_price+round(i.next_price::numeric*i.next_tax/10000)::bigint AS selling_price_paise,
                CASE WHEN i.active AND i.web_published AND i.next_price>0 AND i.kind='medicine' THEN i.available_stock ELSE 0 END AS sellable_stock
         FROM patient_wishlist w JOIN pharmacy_availability i ON i.id=w.item_id
         WHERE w.patient_id=$1 AND ($2::boolean OR (i.sku !~* $3 AND i.name !~* $3))`,
        [pid(req), isQaPatient(req.user), qaFixturePattern],
      ),
    ),
  ),
);
R.put(
  "/patient/wishlist/:id",
  patient,
  A(async (req, res) => {
    const v = z.object({ saved: z.boolean() }).parse(req.body);
    const itemId = id.parse(req.params.id);
    if (v.saved) {
      await requireCatalogMedicine(req, itemId);
      await query(
        "INSERT INTO patient_wishlist(patient_id,item_id) VALUES($1,$2) ON CONFLICT DO NOTHING",
        [pid(req), itemId],
      );
    } else
      await query(
        "DELETE FROM patient_wishlist WHERE patient_id=$1 AND item_id=$2",
        [pid(req), itemId],
      );
    res.json({ ok: true });
  }),
);
R.post(
  "/patient/orders",
  patient,
  A(async (req, res) => {
    const v = z
      .object({
        prescription_only: z.boolean().default(false),
        delivery_mode: z.enum(["delivery", "pickup"]),
        delivery_address: z.string().max(1500).default(""),
        referral_note: z.string().max(500).default(""),
        prescription_id: id.nullable().optional(),
        prescription_document_id: id.nullable().optional(),
        request_key: z.string().uuid(),
      })
      .parse(req.body);
    const result = await transaction(async (db) => {
      await db.query("SELECT id FROM patients WHERE id=$1 FOR UPDATE", [
        pid(req),
      ]);
      const [old] = await db.query(
        "SELECT * FROM pharmacy_orders WHERE request_key=$1",
        [v.request_key],
      );
      if (old) {
        if (Number(old.patient_id) !== pid(req))
          fail(409, "Request key already used.");
        return old;
      }
      if (
        v.prescription_only &&
        (!v.prescription_document_id || v.prescription_id)
      )
        fail(400, "Attach a prescription to start this order.");
      if (!v.prescription_only) {
        await db.query(
          "SELECT item_id FROM patient_cart WHERE patient_id=$1 ORDER BY item_id FOR UPDATE",
          [pid(req)],
        );
        await db.query(
          "SELECT id FROM inventory_items WHERE id IN(SELECT item_id FROM patient_cart WHERE patient_id=$1) ORDER BY id FOR UPDATE",
          [pid(req)],
        );
      }
      const items = v.prescription_only
        ? []
        : await db.query(
            "SELECT c.*,i.active,i.kind,i.sku,i.name,i.prescription_required,i.home_delivery,i.web_published,s.next_price,s.available_stock AS sellable_stock FROM patient_cart c JOIN inventory_items i ON i.id=c.item_id JOIN pharmacy_availability s ON s.id=i.id WHERE c.patient_id=$1",
            [pid(req)],
          );
      if (!v.prescription_only && !items.length)
        fail(400, "Your cart is empty.");
      if (
        v.delivery_mode === "delivery" &&
        v.delivery_address.trim().length < 10
      )
        fail(400, "Enter your complete delivery address.");
      if (
        items.some(
          (i) =>
            !i.active ||
            !i.web_published ||
            !(i.next_price > 0) ||
            i.kind !== "medicine" ||
            Number(i.sellable_stock) < i.quantity ||
            (!isQaPatient(req.user) &&
              (isQaFixture(i.sku) || isQaFixture(i.name))),
        )
      )
        fail(409, "A cart item is unavailable. Refresh your cart.");
      if (v.delivery_mode === "delivery" && items.some((i) => !i.home_delivery))
        fail(400, "Some items are available only for clinic pickup.");
      if (
        v.prescription_id &&
        !(
          await db.query(
            "SELECT 1 FROM prescriptions WHERE id=$1 AND patient_id=$2",
            [v.prescription_id, pid(req)],
          )
        ).length
      )
        fail(403, "Prescription is not linked to your account.");
      if (
        v.prescription_document_id &&
        !(
          await db.query(
            "SELECT 1 FROM documents WHERE id=$1 AND patient_id=$2 AND purpose='prescription'",
            [v.prescription_document_id, pid(req)],
          )
        ).length
      )
        fail(403, "Prescription document is not linked to your account.");
      if (
        items.some((i) => i.prescription_required) &&
        !v.prescription_id &&
        !v.prescription_document_id
      )
        fail(400, "Upload a prescription for the selected medicines.");
      const [o] = await db.query(
        "INSERT INTO pharmacy_orders(patient_id,delivery_mode,delivery_address,referral_note,prescription_id,prescription_document_id,request_key) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *",
        [
          pid(req),
          v.delivery_mode,
          v.delivery_address,
          v.referral_note,
          v.prescription_id || null,
          v.prescription_document_id || null,
          v.request_key,
        ],
      );
      for (const i of items)
        await db.query(
          "INSERT INTO pharmacy_order_items(order_id,item_id,quantity,reserved_until) VALUES($1,$2,$3,now()+interval '2 hours')",
          [o.id, i.item_id, i.quantity],
        );
      if (!v.prescription_only)
        await db.query("DELETE FROM patient_cart WHERE patient_id=$1", [
          pid(req),
        ]);
      await alert(db, "pharmacy_order_created", "order", o.id);
      await notifyPatient(
        db,
        pid(req),
        "order_update",
        [String(o.id), "received for pharmacist review", portalLink("orders")],
        `order:${o.id}:requested`,
      );
      return o;
    });
    res.status(201).json(result);
  }),
);
R.post(
  "/patient/orders/:id/cancel",
  patient,
  A(async (req, res) => {
    const key = id.parse(req.params.id);
    await transaction(async (db) => {
      const [o] = await db.query(
        "SELECT * FROM pharmacy_orders WHERE id=$1 AND patient_id=$2 FOR UPDATE",
        [key, pid(req)],
      );
      if (!o) fail(404, "Order not found.");
      if (o.status === "cancelled") return;
      if (o.status !== "requested" || o.invoice_id)
        fail(409, "This order has already been reviewed.");
      await db.query(
        "UPDATE pharmacy_orders SET status='cancelled',updated_at=now() WHERE id=$1",
        [key],
      );
      await db.query(
        "UPDATE pharmacy_order_items SET reserved_until=NULL WHERE order_id=$1",
        [key],
      );
      await db.query(
        "INSERT INTO pharmacy_order_events(order_id,status,actor_id) VALUES($1,'cancelled',$2)",
        [key, req.user.id],
      );
      await audit(db, req.user, "cancelled", "pharmacy_order", key);
    });
    res.json({ status: "cancelled" });
  }),
);
R.get(
  "/patient/orders",
  patient,
  A(async (req, res) => {
    const orders = await query(
      "SELECT o.*,i.balance_paise,i.total_paise,(SELECT json_agg(json_build_object('status',e.status,'at',e.created_at) ORDER BY e.id) FROM pharmacy_order_events e WHERE e.order_id=o.id) AS events FROM pharmacy_orders o LEFT JOIN invoice_balances i ON i.id=o.invoice_id WHERE o.patient_id=$1 ORDER BY o.id DESC LIMIT 100",
      [pid(req)],
    );
    for (const o of orders)
      o.items = await query(
        "SELECT oi.quantity,oi.reserved_until,i.name FROM pharmacy_order_items oi JOIN inventory_items i ON i.id=oi.item_id WHERE oi.order_id=$1",
        [o.id],
      );
    res.json(orders);
  }),
);
R.post(
  "/patient/lab-orders",
  patient,
  A(async (req, res) => {
    const v = z
      .object({
        test_ids: z.array(id).min(1).max(40),
        collection_mode: z.enum(["clinic", "home"]),
        collection_address: z.string().max(1500).default(""),
        collection_slot_id: id.nullable().optional(),
        external_doctor: z.string().max(200).default(""),
      })
      .parse(req.body);
    res
      .status(201)
      .json(
        await transaction((db) =>
          createLabOrder(db, req.user, { ...v, patient_id: pid(req) }),
        ),
      );
  }),
);
R.get(
  "/patient/reports",
  patient,
  A(async (req, res) => {
    const labs = await query(
      "SELECT l.id,l.sample_code,l.status,l.collection_mode,l.collection_address,l.collection_slot_id,l.created_at,l.released_at,CASE WHEN l.status='released' AND i.balance_paise=0 THEN l.report_document_id END AS report_document_id,i.balance_paise,i.id AS invoice_id,s.starts_at AS collection_at FROM lab_orders l JOIN invoice_balances i ON i.lab_order_id=l.id LEFT JOIN collection_slots s ON s.id=l.collection_slot_id WHERE l.patient_id=$1 ORDER BY l.id DESC LIMIT 100",
      [pid(req)],
    );
    for (const l of labs) {
      const released = l.status === "released" && Number(l.balance_paise) === 0;
      l.items = await query(
        `SELECT t.name,li.package_name,li.price_paise${released ? ",li.result,li.units,li.reference_range,li.flag" : ""} FROM lab_order_items li JOIN lab_tests t ON t.id=li.test_id WHERE li.order_id=$1`,
        [l.id],
      );
    }
    res.json(labs);
  }),
);
R.get(
  "/patient/prescriptions",
  patient,
  A(async (req, res) => {
    const rx = await query(
      "SELECT p.id,p.notes,p.created_at,d.name AS doctor_name FROM prescriptions p JOIN doctors d ON d.id=p.doctor_id WHERE p.patient_id=$1 ORDER BY p.id DESC",
      [pid(req)],
    );
    for (const r of rx)
      r.items = await query(
        "SELECT pi.dosage,pi.frequency,pi.duration,pi.instructions,pi.quantity,i.name FROM prescription_items pi JOIN inventory_items i ON i.id=pi.item_id WHERE pi.prescription_id=$1",
        [r.id],
      );
    res.json(rx);
  }),
);
R.get(
  "/patient/rehab",
  patient,
  A(async (req, res) => {
    const plans = await query(
      "SELECT r.*,d.name AS doctor_name FROM rehab_plans r JOIN doctors d ON d.id=r.doctor_id WHERE r.patient_id=$1 ORDER BY r.id DESC",
      [pid(req)],
    );
    for (const p of plans)
      p.sessions = await query(
        "SELECT session_date,notes,pain_score FROM rehab_sessions WHERE plan_id=$1 ORDER BY session_date",
        [p.id],
      );
    res.json(plans);
  }),
);
R.get(
  "/patient/notifications",
  patient,
  A(async (req, res) =>
    res.json(
      await query(
        "SELECT id,event,status,created_at,sent_at FROM notification_outbox WHERE patient_id=$1 ORDER BY id DESC LIMIT 100",
        [pid(req)],
      ),
    ),
  ),
);
