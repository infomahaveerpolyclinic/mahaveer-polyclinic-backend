import { fail, audit } from "./security.js";
import { createInvoice } from "./billing.js";
import {
  alert,
  notifyPatient,
  dayIST,
  whenIST,
  rupees,
  portalLink,
} from "./events.js";
export async function bookVisit(db, user, v, source) {
  const [s] = await db.query(
    "SELECT s.*,d.active,d.is_demo,d.name AS doctor_name,d.consultation_fee_paise,u.role AS clinical_role FROM doctor_slots s JOIN doctors d ON d.id=s.doctor_id LEFT JOIN users u ON u.id=d.user_id WHERE s.id=$1 FOR UPDATE OF s",
    [v.slot_id],
  );
  if (!s?.available || !s.active || new Date(s.starts_at) <= new Date())
    fail(409, "This appointment time is no longer available.");
  const qaPatient = user?.role === "patient" &&
    /^test(?:\.|@)/.test(user.email || "") &&
    (user.email || "").endsWith("@mahaveer.test");
  if (source === "website" &&
      (s.is_demo || /^QA\s/i.test(s.doctor_name || "")) && !qaPatient)
    fail(404, "This clinician is not available for public booking.");
  if (
    (
      await db.query(
        "SELECT id FROM appointments WHERE slot_id=$1 AND status NOT IN ('cancelled','no_show')",
        [s.id],
      )
    ).length
  )
    fail(409, "This appointment time has already been reserved.");
  let p;
  if (user?.role === "patient")
    [p] = await db.query("SELECT * FROM patients WHERE user_id=$1", [user.id]);
  else if (v.patient_id)
    [p] = await db.query("SELECT * FROM patients WHERE id=$1", [v.patient_id]);
  else {
    [p] = await db.query(
      "SELECT * FROM patients WHERE phone=$1 AND lower(name)=lower($2) AND date_of_birth=$3",
      [v.phone, v.name, v.date_of_birth],
    );
    if (!p) {
      [p] = await db.query(
        "INSERT INTO patients(name,phone,date_of_birth,gender,consent_at,created_by,referrer_id,whatsapp_consent,whatsapp_consent_at) VALUES($1,$2,$3,$4,now(),$5,$6,$7,CASE WHEN $7 THEN now() END) RETURNING *",
        [
          v.name,
          v.phone,
          v.date_of_birth,
          v.gender || "unspecified",
          user.id,
          v.referrer_id || null,
          v.whatsapp_consent === true,
        ],
      );
      await audit(db, user, "create", "patient", p.id);
    }
  }
  if (!p) fail(404, "Patient not found.");
  const service = s.clinical_role === "physio" ? "physio" : "consultation";
  const [a] = await db.query(
    "INSERT INTO appointments(patient_id,slot_id,requested_name,requested_phone,requested_dob,requested_gender,reason,source,status,created_by,referrer_id,referral_note,service,hold_expires_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,'requested',$9,$10,$11,$12,now()+interval '30 minutes') RETURNING *",
    [
      p.id,
      s.id,
      p.name,
      p.phone,
      p.date_of_birth,
      p.gender,
      v.reason || "",
      source,
      user.id,
      v.referrer_id || null,
      v.referral_note || "",
      service,
    ],
  );
  const inv = await createInvoice(db, user, {
    patient_id: p.id,
    doctor_id: s.doctor_id,
    referrer_id: v.referrer_id || null,
    kind: service,
    appointment_id: a.id,
    items: [
      {
        description: `${s.doctor_name} — ${service}`,
        quantity: 1,
        unit_price_paise: Number(s.consultation_fee_paise),
      },
    ],
  });
  await alert(db, "appointment_booked", "appointment", a.id);
  await notifyPatient(
    db,
    p.id,
    "appointment_booked",
    [
      a.appointment_no,
      s.doctor_name,
      whenIST(s.starts_at),
      rupees(inv.total_paise),
      portalLink("appointments"),
    ],
    `appointment:${a.id}:booked`,
  );
  if (Number(inv.total_paise) === 0) await settleInvoice(db, inv.id, user);
  return { ...a, invoice_id: inv.id, total_paise: inv.total_paise };
}
export async function settleInvoice(db, iid, user) {
  const [i] = await db.query("SELECT * FROM invoice_balances WHERE id=$1", [
    iid,
  ]);
  if (!i || i.voided_at || Number(i.balance_paise) > 0) return null;
  if (!i.patient_id || i.kind === "refreshment" || i.kind === "pharmacy")
    return null;
  const [existing] = await db.query(
    "SELECT * FROM queue_tokens WHERE invoice_id=$1",
    [iid],
  );
  if (existing) return existing;
  let scheduled = new Date(),
    did = i.doctor_id,
    aid = null;
  if (i.appointment_id) {
    const [a] = await db.query(
      "SELECT a.*,s.starts_at,s.doctor_id FROM appointments a JOIN doctor_slots s ON s.id=a.slot_id WHERE a.id=$1 FOR UPDATE OF a",
      [i.appointment_id],
    );
    if (!a || ["cancelled", "no_show", "completed"].includes(a.status))
      fail(
        409,
        "This appointment is closed. Reception must resolve the payment.",
      );
    if (dayIST(new Date(a.starts_at)) < dayIST())
      fail(409, "Past appointment cannot receive a token.");
    scheduled = a.starts_at;
    did = a.doctor_id;
    aid = a.id;
    await db.query(
      "UPDATE appointments SET status='confirmed',hold_expires_at=NULL WHERE id=$1 AND status='requested'",
      [a.id],
    );
  }
  if (i.lab_order_id) {
    const [l] = await db.query(
      "SELECT s.starts_at FROM lab_orders l LEFT JOIN collection_slots s ON s.id=l.collection_slot_id WHERE l.id=$1",
      [i.lab_order_id],
    );
    if (l?.starts_at) scheduled = l.starts_at;
  }
  const date = dayIST(new Date(scheduled));
  const [c] = await db.query(
    "INSERT INTO daily_token_counters(service_date,last_number) VALUES($1,1) ON CONFLICT(service_date) DO UPDATE SET last_number=daily_token_counters.last_number+1 RETURNING last_number",
    [date],
  );
  const [t] = await db.query(
    "INSERT INTO queue_tokens(invoice_id,appointment_id,patient_id,doctor_id,service,service_date,number,scheduled_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *",
    [iid, aid, i.patient_id, did, i.kind, date, c.last_number, scheduled],
  );
  await alert(
    db,
    "token_issued",
    "token",
    t.id,
    `Token ${t.number} · ${date}`,
    `token:${t.id}`,
  );
  await notifyPatient(
    db,
    i.patient_id,
    "token_issued",
    [String(t.number), date, whenIST(scheduled), portalLink("appointments")],
    `token:${t.id}:issued`,
  );
  return t;
}
export async function recordPayment(db, user, iid, v) {
  const [i] = await db.query("SELECT * FROM invoices WHERE id=$1 FOR UPDATE", [
    iid,
  ]);
  if (!i || i.voided_at) fail(404, "Active invoice not found.");
  const [old] = await db.query(
    "SELECT * FROM payments WHERE idempotency_key=$1",
    [v.idempotency_key],
  );
  if (old) {
    if (
      Number(old.invoice_id) !== Number(iid) ||
      Number(old.amount_paise) !== v.amount_paise ||
      old.kind !== v.kind ||
      old.method !== v.method ||
      old.reference !== v.reference
    )
      fail(409, "This payment key already belongs to a different transaction.");
    return old;
  }
  const [b] = await db.query("SELECT * FROM invoice_balances WHERE id=$1", [
    iid,
  ]);
  if (v.kind === "payment" && v.amount_paise > Number(b.balance_paise))
    fail(409, "Payment exceeds the outstanding balance.");
  if (v.kind === "refund" && v.amount_paise > Number(b.paid_paise))
    fail(409, "Refund exceeds the amount received.");
  if (v.method !== "cash" && !v.reference)
    fail(400, "The settled bank or payment transaction reference is required.");
  if (i.appointment_id && v.kind === "payment") {
    const [a] = await db.query("SELECT * FROM appointments WHERE id=$1", [
      i.appointment_id,
    ]);
    if (["cancelled", "no_show", "completed"].includes(a.status))
      fail(409, "This appointment is closed. Resolve payment with reception.");
  }
  const [p] = await db.query(
    "INSERT INTO payments(invoice_id,amount_paise,kind,method,reference,reason,idempotency_key,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *",
    [
      iid,
      v.amount_paise,
      v.kind,
      v.method,
      v.reference,
      v.reason || "",
      v.idempotency_key,
      user.id,
    ],
  );
  await audit(db, user, v.kind, "invoice", iid, {
    amount_paise: v.amount_paise,
  });
  if (v.kind === "payment") await settleInvoice(db, iid, user);
  // A financial refund is NOT an instruction to cancel clinical care.
  // An owner/receptionist must cancel the appointment using its dedicated
  // status transition. Check-in still requires the invoice to be settled.
  // Previously the refund pathway silently cancelled active queue tokens,
  // including a ₹50 correction on a ₹500 confirmed consultation.

  if (v.kind === "refund" && i.appointment_id) {
    const [visit] = await db.query(
      "SELECT status FROM appointments WHERE id=$1",
      [i.appointment_id],
    );
    if (["cancelled", "no_show"].includes(visit?.status))
      await voidUnpaidVisit(db, i.appointment_id, "Cancelled visit refunded");
  }
  if (i.patient_id)
    await notifyPatient(
      db,
      i.patient_id,
      v.kind === "payment" ? "payment_confirmed" : "refund_confirmed",
      [i.invoice_no, rupees(v.amount_paise), portalLink("bills")],
      `payment:${p.id}`,
    );
  return p;
}
export async function refreshQueueReminders(db) {
  const [s] = await db.query(
    "SELECT reminder_ahead,average_visit_minutes FROM clinic_settings WHERE id=1",
  );
  const rows = await db.query(
    "SELECT * FROM queue_tokens WHERE service_date=(now() AT TIME ZONE 'Asia/Kolkata')::date AND status IN ('waiting','called','serving') ORDER BY scheduled_at,number",
  );
  for (const t of rows) {
    if (t.status !== "waiting") continue;
    const preceding = rows.filter(
      (x) =>
        String(x.doctor_id) === String(t.doctor_id) &&
        x.service === t.service &&
        (new Date(x.scheduled_at) < new Date(t.scheduled_at) ||
          (new Date(x.scheduled_at).getTime() ===
            new Date(t.scheduled_at).getTime() &&
            x.number < t.number)),
    );
    const ahead = preceding.length;
    if (ahead > Number(s.reminder_ahead)) continue;
    const [avg] = await db.query(
      "SELECT avg(EXTRACT(EPOCH FROM completed_at-started_at)/60) AS minutes FROM queue_tokens WHERE doctor_id IS NOT DISTINCT FROM $1 AND service=$2 AND status='done' AND started_at IS NOT NULL AND completed_at>started_at AND service_date>=CURRENT_DATE-7",
      [t.doctor_id, t.service],
    );
    const visit = Math.max(
      1,
      Math.min(
        120,
        Math.round(Number(avg?.minutes || s.average_visit_minutes)),
      ),
    );
    const estimate = Math.max(
      ahead * visit,
      Math.ceil((new Date(t.scheduled_at) - Date.now()) / 60000),
      0,
    );
    if (estimate > 60) continue;
    await notifyPatient(
      db,
      t.patient_id,
      "queue_reminder",
      [
        String(t.number),
        String(ahead),
        String(estimate),
        portalLink("appointments"),
      ],
      `token:${t.id}:reminder`,
    );
  }
}
export async function syncAppointmentToken(db, aid, status) {
  const mapped = {
    arrived: "waiting",
    in_consultation: "serving",
    completed: "done",
    cancelled: "cancelled",
    no_show: "skipped",
  }[status];
  if (!mapped) return;
  const [t] = await db.query(
    "UPDATE queue_tokens SET status=$1,started_at=CASE WHEN $1='serving' THEN COALESCE(started_at,now()) ELSE started_at END,completed_at=CASE WHEN $1='done' THEN now() ELSE completed_at END WHERE appointment_id=$2 RETURNING *",
    [mapped, aid],
  );
  if (t)
    await alert(
      db,
      {
        waiting: "appointment_arrived",
        serving: "token_serving",
        done: "token_done",
        cancelled: "token_cancelled",
        skipped: "token_skipped",
      }[mapped],
      "token",
      t.id,
    );
  await refreshQueueReminders(db);
}

export async function voidUnpaidVisit(db, appointmentId, reason) {
  const [i] = await db.query(
    "SELECT id FROM invoices WHERE appointment_id=$1 FOR UPDATE",
    [appointmentId],
  );
  if (!i) return;
  const [balance] = await db.query(
    "SELECT paid_paise FROM invoice_balances WHERE id=$1",
    [i.id],
  );
  if (Number(balance.paid_paise) === 0) {
    await db.query(
      "UPDATE invoices SET voided_at=COALESCE(voided_at,now()),void_reason=$1 WHERE id=$2",
      [reason, i.id],
    );
    await db.query(
      "UPDATE payment_submissions SET status='rejected',review_note=$1,reviewed_at=now() WHERE invoice_id=$2 AND status='pending'",
      [reason, i.id],
    );
  } else
    await alert(
      db,
      "refund_review",
      "invoice",
      i.id,
      "Cancelled appointment has a received payment. Review the refund.",
      `cancel-refund:${i.id}`,
    );
}
