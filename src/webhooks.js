import express from "express";
import { createHmac, timingSafeEqual } from "node:crypto";
import { query, transaction } from "./db.js";
import { recordPayment } from "./clinic.js";
import { asyncRoute as A, fail } from "./security.js";
export const webhooks = express.Router();
webhooks.use(express.raw({ type: "application/json", limit: "256kb" }));
function signature(body, header, secret, prefix = "") {
  if (!secret || !Buffer.isBuffer(body) || typeof header !== "string")
    return false;
  const expected =
    prefix + createHmac("sha256", secret).update(body).digest("hex");
  return (
    header.length === expected.length &&
    timingSafeEqual(Buffer.from(header), Buffer.from(expected))
  );
}
webhooks.get("/whatsapp", (req, res) => {
  if (
    process.env.WHATSAPP_VERIFY_TOKEN &&
    req.query["hub.mode"] === "subscribe" &&
    req.query["hub.verify_token"] === process.env.WHATSAPP_VERIFY_TOKEN
  )
    return res
      .type("text/plain")
      .send(String(req.query["hub.challenge"] || ""));
  res.sendStatus(403);
});
webhooks.post(
  "/whatsapp",
  A(async (req, res) => {
    if (
      !signature(
        req.body,
        req.get("x-hub-signature-256"),
        process.env.WHATSAPP_APP_SECRET,
        "sha256=",
      )
    )
      fail(403, "Invalid signature.");
    const body = JSON.parse(req.body.toString());
    const rank = { sent: 1, delivered: 2, read: 3 };
    for (const entry of body.entry || [])
      for (const change of entry.changes || [])
        for (const status of change.value?.statuses || []) {
          if (!["sent", "delivered", "read", "failed"].includes(status.status))
            continue;
          const [old] = await query(
            "SELECT id,status FROM notification_outbox WHERE provider_id=$1",
            [status.id],
          );
          if (
            old &&
            (status.status === "failed" ||
              (rank[status.status] || 0) > (rank[old.status] || 0))
          )
            await query(
              "UPDATE notification_outbox SET status=$1,error_code=$2 WHERE id=$3",
              [
                status.status,
                status.errors?.[0]?.code ? String(status.errors[0].code) : null,
                old.id,
              ],
            );
        }
    res.json({ ok: true });
  }),
);
webhooks.post(
  "/razorpay",
  A(async (req, res) => {
    if (
      !signature(
        req.body,
        req.get("x-razorpay-signature"),
        process.env.RAZORPAY_WEBHOOK_SECRET,
      )
    )
      fail(403, "Invalid signature.");
    const b = JSON.parse(req.body.toString()),
      p = b.payload?.payment?.entity;
    if (b.event !== "payment.captured") return res.json({ ok: true });
    if (!p || p.status !== "captured" || p.currency !== "INR")
      fail(400, "Unsupported payment.");
    await transaction(async (db) => {
      const [order] = await db.query(
        "SELECT * FROM payment_provider_orders WHERE provider_order_id=$1 FOR UPDATE",
        [p.order_id],
      );
      if (!order || Number(order.amount_paise) !== p.amount)
        fail(409, "Payment does not match an issued order.");
      const [invoice] = await db.query("SELECT * FROM invoices WHERE id=$1", [
        order.invoice_id,
      ]);
      await recordPayment(
        db,
        { id: invoice.created_by, role: "system" },
        invoice.id,
        {
          amount_paise: p.amount,
          kind: "payment",
          method:
            p.method === "upi" ? "upi" : p.method === "card" ? "card" : "bank",
          reference: p.id,
          reason: "",
          idempotency_key: "razorpay:" + p.id,
        },
      );
      await db.query(
        "INSERT INTO provider_webhook_events(event_id) VALUES($1) ON CONFLICT DO NOTHING",
        [req.get("x-razorpay-event-id") || p.id],
      );
    });
    res.json({ ok: true });
  }),
);
