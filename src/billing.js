import { fail, audit } from "./security.js";
export async function createInvoice(
  db,
  user,
  {
    patient_id,
    doctor_id = null,
    referrer_id = null,
    kind,
    appointment_id = null,
    lab_order_id = null,
    prescription_id = null,
    items,
    discount_paise = 0,
  },
) {
  if (!items?.length) fail(400, "An invoice needs at least one item.");
  const subtotal = items.reduce(
    (s, i) => s + i.quantity * i.unit_price_paise,
    0,
  );
  if (discount_paise > subtotal) fail(400, "Discount cannot exceed subtotal.");
  // Use the cumulative share to avoid allocating a negative net amount to a small last line.
  let cumulative = 0,
    allocated = 0;
  const lines = items.map((i, n) => {
    const base = i.quantity * i.unit_price_paise;
    cumulative += base;
    const share = subtotal
      ? Number((BigInt(discount_paise) * BigInt(cumulative)) / BigInt(subtotal))
      : 0;
    const discount = share - allocated;
    allocated = share;
    return {
      ...i,
      line_total_paise:
        base -
        discount +
        Math.round(((base - discount) * (i.tax_bps || 0)) / 10000),
    };
  });
  const total = lines.reduce((s, i) => s + i.line_total_paise, 0),
    tax = total - subtotal + discount_paise;
  const [invoice] = await db.query(
    `INSERT INTO invoices(patient_id,doctor_id,referrer_id,kind,appointment_id,lab_order_id,prescription_id,subtotal_paise,discount_paise,tax_paise,total_paise,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
    [
      patient_id,
      doctor_id,
      referrer_id,
      kind,
      appointment_id,
      lab_order_id,
      prescription_id,
      subtotal,
      discount_paise,
      tax,
      total,
      user.id,
    ],
  );
  if (kind === "pharmacy")
    await db.query(
      "UPDATE invoices SET seller_snapshot=(SELECT jsonb_build_object('name',COALESCE(NULLIF(pharmacy_name,''),name),'address',address,'phone',phone,'gstin',pharmacy_gstin,'licence',pharmacy_licence) FROM clinic_settings WHERE id=1) WHERE id=$1",
      [invoice.id],
    );
  for (const i of lines)
    await db.query(
      "INSERT INTO invoice_items(invoice_id,item_id,description,quantity,unit_price_paise,tax_bps,line_total_paise,batch_id,hsn_code,mrp_paise) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
      [
        invoice.id,
        i.item_id || null,
        i.description,
        i.quantity,
        i.unit_price_paise,
        i.tax_bps || 0,
        i.line_total_paise,
        i.batch_id || null,
        i.hsn_code || "",
        i.mrp_paise || 0,
      ],
    );
  await audit(db, user, "create", "invoice", invoice.id, {
    kind,
    total_paise: total,
  });
  return invoice;
}
export async function dispense(
  db,
  user,
  {
    patient_id,
    prescription_id,
    request_key,
    external_prescription_verified = false,
    doctor_buyer = false,
    doctor_id,
    referrer_id,
    items,
    discount_paise = 0,
  },
) {
  if (request_key) {
    const [request] = await db.query(
      "INSERT INTO pharmacy_sale_requests(request_key,created_by) VALUES($1,$2) ON CONFLICT DO NOTHING RETURNING request_key",
      [request_key, user.id],
    );
    if (!request)
      fail(
        409,
        "This sale was already submitted. Check sales history before dispensing again.",
      );
  }
  // Lock a prescription before reading remaining quantities, then lock every inventory item in stable order.
  let prescription;
  if (prescription_id) {
    [prescription] = await db.query(
      "SELECT * FROM prescriptions WHERE id=$1 FOR UPDATE",
      [prescription_id],
    );
    if (!prescription || Number(prescription.patient_id) !== patient_id)
      fail(400, "Prescription does not belong to this patient.");
    doctor_id = prescription.doctor_id;
  }
  const keys = items.map((i) => i.item_id);
  if (new Set(keys).size !== keys.length) fail(400, "Add each medicine once.");
  const lines = [],
    allocations = [];
  for (const selected of [...items].sort((a, b) => a.item_id - b.item_id)) {
    const [item] = await db.query(
      "SELECT * FROM inventory_items WHERE id=$1 AND active=true FOR UPDATE",
      [selected.item_id],
    );
    if (!item || item.kind !== "medicine")
      fail(400, "Select an active medicine.");
    const [rx] = prescription
      ? await db.query(
          "SELECT * FROM prescription_items WHERE prescription_id=$1 AND item_id=$2 FOR UPDATE",
          [prescription.id, item.id],
        )
      : [];
    if (item.prescription_required && !rx && !external_prescription_verified)
      fail(400, `${item.name} needs a matching prescription.`);
    if (prescription && !rx)
      fail(400, "This medicine is not on the selected prescription.");
    if (
      rx &&
      Number(rx.quantity) - Number(rx.dispensed_quantity) < selected.quantity
    )
      fail(
        409,
        "Requested quantity exceeds the undispensed prescription quantity.",
      );
    const [availability] = await db.query(
      "SELECT available_stock FROM pharmacy_availability WHERE id=$1",
      [item.id],
    );
    if (Number(availability.available_stock) < selected.quantity)
      fail(
        409,
        "Insufficient unexpired, unreserved stock for " + item.name + ".",
      );
    const batches = await db.query(
      "SELECT * FROM inventory_batches WHERE item_id=$1 AND quantity>0 AND expires_on>=CURRENT_DATE ORDER BY expires_on,id FOR UPDATE",
      [item.id],
    );
    if (batches.reduce((s, b) => s + Number(b.quantity), 0) < selected.quantity)
      fail(409, `Not enough unexpired stock for ${item.name}.`);
    let left = selected.quantity;
    for (const b of batches) {
      const qty = Math.min(left, Number(b.quantity));
      if (!qty) break;
      await db.query(
        "UPDATE inventory_batches SET quantity=quantity-$1 WHERE id=$2",
        [qty, b.id],
      );
      allocations.push({ batch_id: b.id, quantity: qty });
      lines.push({
        item_id: item.id,
        description: item.name + " · " + b.batch_no,
        quantity: qty,
        unit_price_paise: Number(
          b.selling_price_paise ?? item.selling_price_paise,
        ),
        tax_bps: b.tax_bps ?? item.tax_bps,
        batch_id: b.id,
        hsn_code: b.hsn_code ?? item.hsn_code,
        mrp_paise: b.mrp_paise ?? item.mrp_paise,
      });
      left -= qty;
    }
    if (rx)
      await db.query(
        "UPDATE prescription_items SET dispensed_quantity=dispensed_quantity+$1 WHERE id=$2",
        [selected.quantity, rx.id],
      );
  }
  if (doctor_buyer) {
    const [settings] = await db.query(
      "SELECT doctor_discount_bps FROM clinic_settings WHERE id=1",
    );
    discount_paise = Math.floor(
      (lines.reduce((sum, l) => sum + l.quantity * l.unit_price_paise, 0) *
        Number(settings.doctor_discount_bps)) /
        10000,
    );
  }
  const invoice = await createInvoice(db, user, {
    patient_id,
    doctor_id: doctor_id || null,
    referrer_id: referrer_id || null,
    kind: "pharmacy",
    prescription_id: prescription_id || null,
    items: lines,
    discount_paise,
  });
  if (request_key)
    await db.query(
      "UPDATE pharmacy_sale_requests SET invoice_id=$2 WHERE request_key=$1",
      [request_key, invoice.id],
    );
  for (const a of allocations)
    await db.query(
      "INSERT INTO stock_movements(batch_id,quantity,kind,reason,invoice_id,created_by) VALUES($1,$2,'dispense','Pharmacy sale',$3,$4)",
      [a.batch_id, -a.quantity, invoice.id, user.id],
    );
  return invoice;
}
