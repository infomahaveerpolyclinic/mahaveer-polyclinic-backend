import { isQaFixture, isQaPatient } from "./qa-catalog.js";
import { fail, token, audit, doctorId, canAccessPatient } from "./security.js";
import { createInvoice } from "./billing.js";
import { alert, notifyPatient, portalLink } from "./events.js";
import { settleInvoice } from "./clinic.js";
export async function createLabOrder(db, user, v) {
  if (new Set(v.test_ids).size !== v.test_ids.length)
    fail(400, "Select each laboratory test once.");
  if (["doctor", "physio"].includes(user.role)) {
    if (!(await canAccessPatient(user, v.patient_id, db)))
      fail(403, "Patient is outside your assigned work.");
    v.doctor_id = await doctorId(user, db);
  }
  if (v.encounter_id) {
    const [e] = await db.query("SELECT * FROM encounters WHERE id=$1", [
      v.encounter_id,
    ]);
    if (
      !e ||
      Number(e.patient_id) !== v.patient_id ||
      (v.doctor_id && Number(e.doctor_id) !== v.doctor_id)
    )
      fail(400, "Encounter does not match this patient.");
    v.doctor_id = e.doctor_id;
  }
  if (v.partner_id) {
    const [partner] = await db.query(
      "SELECT id FROM lab_partners WHERE id=$1 AND active=true",
      [v.partner_id],
    );
    if (!partner) fail(400, "Choose an active laboratory partner.");
  }
  if (["inbound", "outbound"].includes(v.direction) && !v.partner_id)
    fail(400, "Select the referring or receiving laboratory.");
  if (v.collection_mode === "home") {
    if (
      !v.collection_slot_id ||
      !v.collection_address ||
      v.collection_address.trim().length < 10
    )
      fail(
        400,
        "Choose an available collection time and enter the complete address.",
      );
    const [slot] = await db.query(
      "SELECT * FROM collection_slots WHERE id=$1 AND active=true AND starts_at>now() FOR UPDATE",
      [v.collection_slot_id],
    );
    if (!slot) fail(409, "This collection time is unavailable.");
    const [count] = await db.query(
      "SELECT count(*) AS n FROM lab_orders WHERE collection_slot_id=$1",
      [slot.id],
    );
    if (Number(count.n) >= slot.capacity)
      fail(409, "This collection window is full.");
  } else v.collection_slot_id = null;
  const tests = [];
  for (const tid of v.test_ids) {
    const [t] = await db.query(
      "SELECT * FROM lab_tests WHERE id=$1 AND active=true",
      [tid],
    );
    if (!t || (user.role === "patient" && !isQaPatient(user) &&
        (isQaFixture(t.code) || isQaFixture(t.name))))
      fail(400, "This laboratory test is unavailable.");
    if (v.collection_mode === "home" && !t.home_collection)
      fail(400, `${t.name} requires clinic collection.`);
    if (v.partner_id && v.direction === "inbound") {
      const [price] = await db.query(
        "SELECT price_paise FROM lab_partner_prices WHERE partner_id=$1 AND test_id=$2",
        [v.partner_id, t.id],
      );
      if (price) t.price_paise = price.price_paise;
    }
    tests.push(t);
  }
  const [l] = await db.query(
    "INSERT INTO lab_orders(patient_id,doctor_id,encounter_id,referrer_id,external_doctor,sample_code,created_by,partner_id,direction,collection_mode,collection_address,collection_slot_id,transport_note,partner_reference) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING *",
    [
      v.patient_id,
      v.doctor_id || null,
      v.encounter_id || null,
      v.referrer_id || null,
      v.external_doctor || "",
      "LAB-" + token().slice(0, 10).toUpperCase(),
      user.id,
      v.partner_id || null,
      v.direction || "internal",
      v.collection_mode || "clinic",
      v.collection_address || "",
      v.collection_slot_id || null,
      v.transport_note || "",
      v.partner_reference || "",
    ],
  );
  for (const t of tests)
    await db.query(
      "INSERT INTO lab_order_items(order_id,test_id,price_paise) VALUES($1,$2,$3)",
      [l.id, t.id, t.price_paise],
    );
  const invoice = await createInvoice(db, user, {
    patient_id: v.patient_id,
    doctor_id: v.doctor_id || null,
    referrer_id: v.referrer_id || null,
    kind: "lab",
    lab_order_id: l.id,
    items: tests.map((t) => ({
      description: t.name,
      quantity: 1,
      unit_price_paise: Number(t.price_paise),
    })),
  });
  await audit(db, user, "create", "lab_order", l.id);
  if (v.collection_mode === "home")
    await alert(db, "home_collection_booked", "lab_order", l.id);
  await notifyPatient(
    db,
    v.patient_id,
    "lab_booked",
    [l.sample_code, v.collection_mode || "clinic", portalLink("reports")],
    `lab:${l.id}:booked`,
  );
  if (Number(invoice.total_paise) === 0)
    await settleInvoice(db, invoice.id, user);
  return { ...l, invoice_id: invoice.id };
}
