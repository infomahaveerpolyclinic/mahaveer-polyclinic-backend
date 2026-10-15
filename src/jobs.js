import { query, transaction } from "./db.js";
import { alert, dayIST } from "./events.js";
import { refreshQueueReminders, voidUnpaidVisit } from "./clinic.js";
import { sendTemplate, whatsappReady } from "./whatsapp.js";
export async function maintenance() {
  await transaction(async (db) => {
    const bills = await db.query(
      "SELECT i.id,i.appointment_id FROM invoices i JOIN appointments a ON a.id=i.appointment_id WHERE a.status='requested' AND a.hold_expires_at<now() ORDER BY i.id LIMIT 100",
    );
    for (const b of bills) {
      await db.query("SELECT id FROM invoices WHERE id=$1 FOR UPDATE", [b.id]);
      const [balance] = await db.query(
        "SELECT balance_paise FROM invoice_balances WHERE id=$1",
        [b.id],
      );
      const [a] = await db.query(
        "SELECT * FROM appointments WHERE id=$1 AND status='requested' AND hold_expires_at<now() FOR UPDATE",
        [b.appointment_id],
      );
      if (a && Number(balance.balance_paise) > 0) {
        await db.query(
          "UPDATE appointments SET status='cancelled',hold_expires_at=NULL WHERE id=$1",
          [a.id],
        );
        await voidUnpaidVisit(db, a.id, "Appointment hold expired");
        await alert(
          db,
          "appointment_expired",
          "appointment",
          a.id,
          "",
          `expired:${a.id}`,
        );
      }
    }
    await refreshQueueReminders(db);
    const batches = await db.query(
      "SELECT b.*,i.name,(b.expires_on-CURRENT_DATE) AS days_left FROM inventory_batches b JOIN inventory_items i ON i.id=b.item_id WHERE b.quantity>0 AND b.expires_on<=CURRENT_DATE+30",
    );
    for (const b of batches) {
      const code =
        b.days_left < 0
          ? "stock_expired"
          : b.days_left <= 1
            ? "stock_expiry_1"
            : b.days_left <= 7
              ? "stock_expiry_7"
              : "stock_expiring";
      await alert(
        db,
        code,
        "batch",
        b.id,
        `${b.name} · ${b.batch_no} · ${b.expires_on} · ${b.quantity} remaining`,
        `${code}:${b.id}:${dayIST()}`,
      );
    }
    const stock = await db.query(
      "SELECT id,name,sellable_stock FROM inventory_summary WHERE active=true AND sellable_stock<=reorder_level",
    );
    for (const s of stock)
      await alert(
        db,
        Number(s.sellable_stock) ? "stock_low" : "stock_empty",
        "item",
        s.id,
        s.name,
        `low:${s.id}:${dayIST()}`,
      );
    for (const b of await db.query(
      "SELECT id,bill_number,balance_paise FROM purchase_balances WHERE balance_paise>0 AND due_date<=CURRENT_DATE",
    ))
      await alert(
        db,
        "supplier_due",
        "purchase",
        b.id,
        `Bill ${b.bill_number} has an outstanding balance.`,
        `supplier:${b.id}:${dayIST()}`,
      );
    await db.query(
      "DELETE FROM otp_challenges WHERE expires_at<now()-interval '1 day'",
    );
    await db.query("DELETE FROM sessions WHERE expires_at<now()");
    await db.query("DELETE FROM api_rate_buckets WHERE expires_at<now()");
  });
}
export async function deliverNotifications() {
  if (!whatsappReady()) {
    const pending = await query(
      "SELECT 1 FROM notification_outbox WHERE status IN ('pending','blocked') LIMIT 1",
    );
    if (pending.length)
      await alert(
        { query },
        "notification_blocked",
        "integration",
        "whatsapp",
        "",
        `wa-config:${dayIST()}`,
      );
    return;
  }
  await query(
    "UPDATE notification_outbox SET status='pending',locked_at=NULL WHERE status='sending' AND locked_at<now()-interval '5 minutes'",
  );
  for (let n = 0; n < 20; n++) {
    const job = await transaction(async (db) => {
      const [j] = await db.query(
        "SELECT o.* FROM notification_outbox o JOIN patients p ON p.id=o.patient_id WHERE o.status IN ('pending','blocked') AND o.next_attempt_at<=now() AND p.whatsapp_consent=true ORDER BY o.id LIMIT 1 FOR UPDATE OF o SKIP LOCKED",
      );
      if (j)
        await db.query(
          "UPDATE notification_outbox SET status='sending',locked_at=now(),attempts=attempts+1 WHERE id=$1",
          [j.id],
        );
      return j;
    });
    if (!job) break;
    try {
      const providerId = await sendTemplate(job.phone, job.event, job.params);
      await query(
        "UPDATE notification_outbox SET status='sent',provider_id=$1,sent_at=now(),error_code=NULL WHERE id=$2",
        [providerId, job.id],
      );
    } catch (e) {
      const blocked = e.code === "CONFIG_MISSING",
        failed = Number(job.attempts) >= 4;
      await query(
        "UPDATE notification_outbox SET status=$1,error_code=$2,next_attempt_at=now()+($3::integer*interval '1 second'),locked_at=NULL WHERE id=$4",
        [
          blocked ? "blocked" : failed ? "failed" : "pending",
          String(e.code || "NETWORK_ERROR"),
          blocked ? 300 : Math.min(3600, 30 * 2 ** job.attempts),
          job.id,
        ],
      );
      if (failed || blocked)
        await alert(
          { query },
          blocked ? "notification_blocked" : "notification_failed",
          "notification",
          job.id,
          "",
          `notification:${job.id}:${blocked ? "blocked" : "failed"}`,
        );
    }
  }
}
