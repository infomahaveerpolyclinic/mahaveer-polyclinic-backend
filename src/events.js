import { query } from "./db.js";
export const dayIST = (d = new Date()) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(d);
export const whenIST = (d) =>
  new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata",
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(d));
export const rupees = (n) =>
  new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR" }).format(
    Number(n) / 100,
  );
export async function alert(
  db,
  code,
  type = "",
  id = "",
  detail = "",
  key = null,
) {
  await db.query(
    "INSERT INTO alerts(code,entity_type,entity_id,detail,dedupe_key) VALUES($1,$2,$3,$4,$5) ON CONFLICT(dedupe_key) DO NOTHING",
    [code, type, String(id), detail, key],
  );
}
export async function notifyPatient(db, pid, event, params, key) {
  const [p] = await db.query(
    "SELECT phone,whatsapp_consent FROM patients WHERE id=$1",
    [pid],
  );
  if (!p?.whatsapp_consent) return;
  await db.query(
    "INSERT INTO notification_outbox(patient_id,phone,event,params,dedupe_key) VALUES($1,$2,$3,$4,$5) ON CONFLICT(dedupe_key) DO NOTHING",
    [pid, p.phone, event, JSON.stringify(params.map(String)), key],
  );
}
export const portalLink = (section) =>
  `${process.env.PATIENT_URL || "http://localhost:5173"}/#${section}`;
export async function auditEvent(db, user, action, type, id) {
  const map = {
    "patient:create": "patient_registered",
    "patient:update": "patient_updated",
    "invoice:create": "invoice_created",
    "invoice:payment": "payment_received",
    "invoice:refund": "refund_recorded",
    "doctor:availability_added": "slot_added",
    "slot:availability_changed": "slot_blocked",
    "prescription:create": "prescription_created",
    "lab_order:create": "lab_order_created",
    "lab_order:collected": "sample_collected",
    "lab_order:processing": "sample_processing",
    "lab_order:awaiting_review": "lab_review",
    "lab_order:released": "lab_released",
    "encounter:sign": "encounter_signed",
    "rehab_plan:create": "rehab_created",
    "rehab_session:complete": "rehab_session",
    "user:create": "user_created",
    "user:update": "user_changed",
    "user:password_changed": "password_changed",
    "clinic_settings:update": "settings_updated",
    "session:login": "login_recorded",
    "stock:adjust": "stock_adjusted",
  };
  const code = map[`${type}:${action}`];
  if (code) await alert(db, code, type, id);
  if (type === "patient" && action === "create") {
    const [p] = await db.query("SELECT name FROM patients WHERE id=$1", [id]);
    await notifyPatient(
      db,
      id,
      "registration",
      [p.name, portalLink("profile")],
      `patient:${id}:registration`,
    );
  }
  if (type === "lab_order" && action === "released") {
    const [l] = await db.query(
      "SELECT patient_id,sample_code FROM lab_orders WHERE id=$1",
      [id],
    );
    await notifyPatient(
      db,
      l.patient_id,
      "report_ready",
      [l.sample_code, portalLink("reports")],
      `lab:${id}:released`,
    );
  }
}
