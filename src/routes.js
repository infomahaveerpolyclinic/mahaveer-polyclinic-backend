import { canUsePage, hasPageOverrides, requirePage } from "./staff-page-access.js";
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
import { z, id, text, note, money, date } from "./validation.js";
import { patientRoutes } from "./patient-routes.js";
import { opsRoutes } from "./ops-routes.js";
import { recordPayment, refreshQueueReminders } from "./clinic.js";
import { createLabOrder } from "./lab-service.js";
import { alert, notifyPatient, portalLink } from "./events.js";
import { consumeLimit } from "./limits.js";
export const advanced = express.Router();
const R = advanced;
R.use(patientRoutes);
R.use(opsRoutes);
export const paymentSchema = z.object({
  amount_paise: money.refine((n) => n > 0),
  kind: z.enum(["payment", "refund"]).default("payment"),
  method: z.enum(["cash", "upi", "card", "bank"]),
  reference: z.string().trim().max(100).default(""),
  reason: z.string().trim().max(500).default(""),
  idempotency_key: z.string().min(8).max(150),
});
const finance = roles(
  "owner",
  "receptionist",
  "accountant",
  "lab",
  "lab_manager",
  "pharmacy",
);
function checkFinance(user, i) {
  if (user.role === "pharmacy" && i.kind !== "pharmacy")
    fail(403, "Pharmacy invoices only.");
  if (["lab", "lab_manager"].includes(user.role) && i.kind !== "lab")
    fail(403, "Laboratory invoices only.");
}
R.post(
  "/invoices/:id/payments",
  finance,
  A(async (req, res) => {
    const v = paymentSchema.parse(req.body),
      iid = id.parse(req.params.id);
    if (v.kind === "refund" && !["owner", "accountant"].includes(req.user.role))
      fail(403, "Only the owner or accountant can record refunds.");
    if (v.kind === "refund" && v.reason.length < 5)
      fail(400, "Enter the reason for the refund.");
    const [i] = await query("SELECT kind FROM invoices WHERE id=$1", [iid]);
    if (!i) fail(404, "Invoice not found.");
    checkFinance(req.user, i);
    res
      .status(201)
      .json(await transaction((db) => recordPayment(db, req.user, iid, v)));
  }),
);
R.get(
  "/payment-submissions",
  finance,
  A(async (req, res) => {
    const filter =
      req.user.role === "pharmacy"
        ? "AND i.kind='pharmacy'"
        : ["lab", "lab_manager"].includes(req.user.role)
          ? "AND i.kind='lab'"
          : "";
    res.json(
      await query(
        `SELECT s.*,p.name AS patient_name,i.invoice_no,i.kind FROM payment_submissions s JOIN patients p ON p.id=s.patient_id JOIN invoices i ON i.id=s.invoice_id WHERE true ${filter} ORDER BY s.id DESC LIMIT 200`,
      ),
    );
  }),
);
R.post(
  "/payment-submissions/:id/review",
  finance,
  A(async (req, res) => {
    const v = z
      .object({
        approved: z.boolean(),
        note: z.string().trim().min(3).max(500),
      })
      .parse(req.body);
    await transaction(async (db) => {
      const [s] = await db.query(
        "SELECT * FROM payment_submissions WHERE id=$1 FOR UPDATE",
        [id.parse(req.params.id)],
      );
      if (!s || s.status !== "pending")
        fail(409, "This payment has already been reviewed.");
      const [i] = await db.query("SELECT kind FROM invoices WHERE id=$1", [
        s.invoice_id,
      ]);
      checkFinance(req.user, i);
      let payment = null;
      if (v.approved)
        payment = await recordPayment(db, req.user, s.invoice_id, {
          amount_paise: Number(s.amount_paise),
          kind: "payment",
          method: "upi",
          reference: s.reference,
          reason: "",
          idempotency_key: "submission:" + s.id,
        });
      await db.query(
        "UPDATE payment_submissions SET status=$1,review_note=$2,reviewed_by=$3,reviewed_at=now(),payment_id=$4 WHERE id=$5",
        [
          v.approved ? "approved" : "rejected",
          v.note,
          req.user.id,
          payment?.id || null,
          s.id,
        ],
      );
      if (!v.approved) {
        await alert(db, "payment_rejected", "submission", s.id);
        await notifyPatient(
          db,
          s.patient_id,
          "payment_rejected",
          [s.reference, portalLink("bills")],
          `submission:${s.id}:rejected`,
        );
      }
    });
    res.json({ ok: true });
  }),
);
R.get(
  "/queue",
  roles("owner", "receptionist", "doctor", "physio", "lab", "lab_manager"),
  A(async (req, res) => {
    const d = date.parse(
      req.query.date ||
        new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(
          new Date(),
        ),
    );
    let filter = "",
      params = [d];
    if (["doctor", "physio"].includes(req.user.role)) {
      filter = "AND t.doctor_id=$2";
      params.push((await doctorId(req.user)) || 0);
    }
    if (["lab", "lab_manager"].includes(req.user.role))
      filter = "AND t.service='lab'";
    res.json(
      await query(
        `SELECT t.*,p.name AS patient_name,p.patient_no,d.name AS doctor_name,a.reason,a.status AS appointment_status FROM queue_tokens t JOIN patients p ON p.id=t.patient_id LEFT JOIN doctors d ON d.id=t.doctor_id LEFT JOIN appointments a ON a.id=t.appointment_id WHERE t.service_date=$1 ${filter} ORDER BY t.scheduled_at,t.number`,
        params,
      ),
    );
  }),
);
R.post(
  "/queue/:id/action",
  roles("owner", "receptionist", "doctor", "physio", "lab", "lab_manager"),
  A(async (req, res) => {
    const v = z
      .object({ action: z.enum(["call", "skip", "recall", "complete"]) })
      .parse(req.body);
    await transaction(async (db) => {
      const [t] = await db.query(
        "SELECT * FROM queue_tokens WHERE id=$1 FOR UPDATE",
        [id.parse(req.params.id)],
      );
      if (!t) fail(404, "Token not found.");
      if (
        t.service_date !==
        new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(
          new Date(),
        )
      )
        fail(409, "Only today’s tokens can be called.");
      if (
        ["doctor", "physio"].includes(req.user.role) &&
        Number(t.doctor_id) !== Number(await doctorId(req.user, db))
      )
        fail(403, "This is another clinician’s queue.");
      if (["lab", "lab_manager"].includes(req.user.role) && t.service !== "lab")
        fail(403, "Laboratory queue only.");
      const allowed = {
        call: ["waiting"],
        skip: ["waiting", "called"],
        recall: ["skipped"],
        complete: ["called"],
      };
      if (!allowed[v.action].includes(t.status))
        fail(409, "This action does not match the token status.");
      if (v.action === "complete" && t.appointment_id)
        fail(
          409,
          "The clinician must sign notes and complete the appointment.",
        );
      const status = {
        call: "called",
        skip: "skipped",
        recall: "waiting",
        complete: "done",
      }[v.action];
      await db.query(
        "UPDATE queue_tokens SET status=$1,called_at=CASE WHEN $1='called' THEN now() ELSE called_at END,completed_at=CASE WHEN $1='done' THEN now() ELSE completed_at END WHERE id=$2",
        [status, t.id],
      );
      await alert(
        db,
        {
          called: "token_called",
          skipped: "token_skipped",
          waiting: "token_issued",
          done: "token_done",
        }[status],
        "token",
        t.id,
      );
      if (status === "called")
        await notifyPatient(
          db,
          t.patient_id,
          "token_called",
          [String(t.number), portalLink("appointments")],
          `token:${t.id}:called:${t.status}`,
        );
      await refreshQueueReminders(db);
      await audit(db, req.user, v.action, "token", t.id);
    });
    res.json({ ok: true });
  }),
);
R.post(
  "/lab-orders",
  roles("owner", "receptionist", "doctor", "physio", "lab", "lab_manager"),
  A(async (req, res) => {
    const v = z
      .object({
        patient_id: id,
        doctor_id: id.nullable().optional(),
        encounter_id: id.nullable().optional(),
        referrer_id: id.nullable().optional(),
        external_doctor: z.string().max(200).default(""),
        test_ids: z.array(id).min(1).max(40),
        partner_id: id.nullable().optional(),
        direction: z
          .enum(["internal", "inbound", "outbound"])
          .default("internal"),
        collection_mode: z
          .enum(["clinic", "home", "partner"])
          .default("clinic"),
        collection_address: note,
        collection_slot_id: id.nullable().optional(),
        transport_note: note,
        partner_reference: z.string().max(200).default(""),
      })
      .parse(req.body);
    res
      .status(201)
      .json(await transaction((db) => createLabOrder(db, req.user, v)));
  }),
);
R.post(
  "/lab-orders/:id/sample-events",
  roles("owner", "lab", "lab_manager"),
  A(async (req, res) => {
    const v = z
        .object({
          event: z.enum([
            "received",
            "dispatched",
            "rejected",
            "recollection_requested",
            "partner_report_received",
          ]),
          notes: z.string().trim().min(3).max(1500),
        })
        .parse(req.body),
      lid = id.parse(req.params.id);
    await query(
      "INSERT INTO lab_sample_events(order_id,event,notes,actor_id) VALUES($1,$2,$3,$4)",
      [lid, v.event, v.notes, req.user.id],
    );
    if (["received", "dispatched"].includes(v.event))
      await alert({ query }, "sample_" + v.event, "lab_order", lid);
    await audit({ query }, req.user, v.event, "sample", lid);
    res.json({ ok: true });
  }),
);
R.get(
  "/lab-orders/:id/sample-events",
  roles("owner", "lab", "lab_manager"),
  A(async (req, res) =>
    res.json(
      await query(
        "SELECT e.*,u.name AS actor FROM lab_sample_events e JOIN users u ON u.id=e.actor_id WHERE order_id=$1 ORDER BY e.id",
        [id.parse(req.params.id)],
      ),
    ),
  ),
);
R.post(
  "/documents",
  roles(...operations, "patient"),
  A(async (req, res) => {
    const v = z
      .object({
        purpose: z.enum(["prescription", "supplier_bill", "lab_attachment"]),
        filename: z.string().min(1).max(200),
        data: z.string().max(7000000),
        patient_id: id.nullable().optional(),
      })
      .parse(req.body);
    if (hasPageOverrides(req.user) && req.user.role !== "patient") {
      if (v.purpose === "supplier_bill") requirePage(req, "purchases", "write");
      if (v.purpose === "lab_attachment") requirePage(req, "lab-exchange", "write");
    }
    if (!(await consumeLimit("upload:" + req.user.id, 30, 60)))
      fail(429, "Upload limit reached. Try later.");
    let patientId = v.patient_id || null;
    if (req.user.role === "patient") {
      if (v.purpose !== "prescription")
        fail(403, "Patients can upload prescriptions only.");
      patientId = req.user.patient_id;
    } else if (v.purpose === "supplier_bill") {
      if (!["owner", "pharmacy", "inventory"].includes(req.user.role))
        fail(403, "Purchase access required.");
      patientId = null;
    } else if (!patientId || !(await canAccessPatient(req.user, patientId)))
      fail(403, "This patient is outside your assigned work.");
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(v.data))
      fail(400, "Invalid document encoding.");
    const b = Buffer.from(v.data, "base64");
    if (!b.length || b.length > 2097152)
      fail(400, "Files must be smaller than 2 MB.");
    const mime =
      b.subarray(0, 5).toString() === "%PDF-"
        ? "application/pdf"
        : b
              .subarray(0, 8)
              .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
          ? "image/png"
          : b[0] === 255 && b[1] === 216 && b[2] === 255
            ? "image/jpeg"
            : null;
    if (!mime) fail(400, "Upload a PDF, PNG or JPEG file.");
    const [d] = await query(
      "INSERT INTO documents(owner_id,patient_id,purpose,filename,mime_type,content,size_bytes) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id,filename,purpose",
      [
        req.user.id,
        patientId,
        v.purpose,
        v.filename.replace(/[^a-zA-Z0-9._ -]/g, "_"),
        mime,
        b,
        b.length,
      ],
    );
    await alert({ query }, "document_uploaded", "document", d.id);
    res.status(201).json(d);
  }),
);
R.get(
  "/documents/:id",
  roles(...operations, "patient"),
  A(async (req, res) => {
    const [d] = await query("SELECT * FROM documents WHERE id=$1", [
      id.parse(req.params.id),
    ]);
    if (!d) fail(404, "Document not found.");
    if (hasPageOverrides(req.user) && req.user.role !== "patient") {
      if (d.purpose === "supplier_bill") requirePage(req, "purchases", "read");
      if (d.purpose === "lab_attachment") requirePage(req, "lab-exchange", "read");
      if (d.purpose === "prescription" && !canUsePage(req.user, "orders", "read"))
        requirePage(req, "pharmacy", "read");
    }
    if (req.user.role === "patient") {
      if (
        Number(d.patient_id) !== Number(req.user.patient_id) ||
        d.purpose === "supplier_bill"
      )
        fail(403, "Document access denied.");
      if (d.purpose === "lab_attachment") {
        const [l] = await query(
          "SELECT l.id FROM lab_orders l JOIN invoice_balances i ON i.lab_order_id=l.id WHERE l.report_document_id=$1 AND l.status='released' AND i.balance_paise=0",
          [d.id],
        );
        if (!l) fail(403, "Report is not released.");
      }
    } else if (d.purpose === "supplier_bill") {
      if (
        !["owner", "pharmacy", "inventory", "accountant"].includes(
          req.user.role,
        )
      )
        fail(403, "Document access denied.");
    } else if (
      !d.patient_id ||
      !(await canAccessPatient(req.user, d.patient_id))
    )
      fail(403, "Document access denied.");
    await audit({ query }, req.user, "download", "document", d.id);
    res
      .set({
        "Content-Type": d.mime_type,
        "Content-Disposition": `attachment; filename="${d.filename.replaceAll('"', "_")}"`,
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
        "Cache-Control": "no-store",
      })
      .send(Buffer.from(d.content));
  }),
);
R.post(
  "/inventory/receive",
  roles("owner", "inventory", "pharmacy"),
  (req, res) =>
    res.status(409).json({
      error:
        "Receive stock through Purchase bills. A supplier bill document and complete batch details are required.",
    }),
);
R.post("/inventory/adjust", (req, res, next) => {
  if (Number(req.body.quantity) > 0)
    return res.status(400).json({
      error:
        "Positive stock additions require a supplier bill. Use Purchase bills.",
    });
  next();
});

R.post(
  "/lab-orders/:id/report-document",
  roles("owner", "lab", "lab_manager"),
  A(async (req, res) => {
    const v = z.object({ document_id: id }).parse(req.body),
      lid = id.parse(req.params.id);
    await transaction(async (db) => {
      const [l] = await db.query(
        "SELECT * FROM lab_orders WHERE id=$1 FOR UPDATE",
        [lid],
      );
      if (!l) fail(404, "Lab order not found.");
      if (l.status === "released")
        fail(409, "Released reports cannot be replaced.");
      const [d] = await db.query(
        "SELECT id FROM documents WHERE id=$1 AND patient_id=$2 AND purpose='lab_attachment'",
        [v.document_id, l.patient_id],
      );
      if (!d) fail(400, "Choose a report uploaded for this patient.");
      await db.query(
        "UPDATE lab_orders SET report_document_id=$1 WHERE id=$2",
        [d.id, l.id],
      );
      await db.query(
        "INSERT INTO lab_sample_events(order_id,event,notes,actor_id) VALUES($1,'partner_report_received','Partner report attachment uploaded for review',$2)",
        [l.id, req.user.id],
      );
      await audit(db, req.user, "report_attached", "lab_order", l.id);
    });
    res.json({ ok: true });
  }),
);
