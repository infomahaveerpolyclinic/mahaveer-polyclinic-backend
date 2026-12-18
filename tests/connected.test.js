import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { readFile, readdir } from "node:fs/promises";
import { randomUUID, createHmac, createHash } from "node:crypto";
process.env.NODE_ENV = "test";
process.env.DATABASE_URL = "";
process.env.CLOUDINARY_URL = "";
process.env.CLOUDINARY_ASSET_FOLDER = "";
for (const key of [
  "RAZORPAY_KEY_ID",
  "RAZORPAY_KEY_SECRET",
  "RAZORPAY_WEBHOOK_SECRET",
  "WHATSAPP_ACCESS_TOKEN",
  "WHATSAPP_PHONE_NUMBER_ID",
  "WHATSAPP_TEMPLATES_JSON",
  "WHATSAPP_APP_SECRET",
  "WHATSAPP_VERIFY_TOKEN",
])
  process.env[key] = "";
globalThis.fetch = async () => {
  throw new Error("External HTTP is disabled in local QA");
};
process.env.PGLITE_PATH = "memory://";
process.env.AUTH_SECRET = "test-only-secret-".repeat(6);
process.env.APP_ORIGINS =
  "http://localhost:5173,http://localhost:5174,http://localhost:5175";
const { execute, query, transaction, close } = await import("../src/db.js");
const { hashPassword, hash } = await import("../src/security.js");
const { app } = await import("../src/app.js");
const { maintenance, deliverNotifications } = await import("../src/jobs.js");
const { dayIST } = await import("../src/events.js");
const origin = "http://localhost:5174",
  actors = {},
  f = {};
const password = "Test-only-password-4f77";
const catalogPhoto = "https://example.test/catalog-fixture.png";
async function call(who, method, path, body) {
  let r = (who ? actors[who].agent : request(app))
    [method]("/api" + path)
    .set("Origin", origin);
  if (who) r = r.set("X-CSRF-Token", actors[who].csrf);
  if (body !== undefined) r = r.send(body);
  return r;
}
function ok(r, status = 200) {
  assert.equal(r.status, status, JSON.stringify(r.body));
  return r.body;
}
async function makeSlot(day, minute) {
  const start = new Date(`${day}T09:00:00+05:30`);
  start.setMinutes(start.getMinutes() + minute);
  const [s] = await query(
    "INSERT INTO doctor_slots(doctor_id,starts_at,ends_at) VALUES($1,$2,$3) RETURNING *",
    [
      f.doctor.id,
      start.toISOString(),
      new Date(+start + 10 * 60000).toISOString(),
    ],
  );
  return s;
}
async function book(who, slot) {
  return ok(
    await call(
      who,
      "post",
      who.startsWith("patient") ? "/patient/appointments" : "/appointments",
      who.startsWith("patient")
        ? { slot_id: Number(slot.id), reason: "Routine visit" }
        : {
            slot_id: Number(slot.id),
            patient_id: Number(f.patient.id),
            name: f.patient.name,
            phone: f.patient.phone,
            date_of_birth: "1990-01-01",
            gender: "unspecified",
            reason: "Routine visit",
            consent: true,
          },
    ),
    201,
  );
}
async function pay(
  invoice,
  actor = "owner",
  amount = 50000,
  key = randomUUID(),
) {
  return call(actor, "post", `/invoices/${invoice}/payments`, {
    amount_paise: amount,
    kind: "payment",
    method: "cash",
    reference: "",
    idempotency_key: key,
  });
}
before(async () => {
  for (const file of (await readdir(new URL("../sql/", import.meta.url)))
    .filter((f) => /^\d+.*\.sql$/.test(f))
    .sort())
    await execute(
      await readFile(new URL("../sql/" + file, import.meta.url), "utf8"),
    );
  assert.equal((await query("SELECT count(*) AS n FROM patients"))[0].n, 0);
  for (const role of [
    "owner",
    "receptionist",
    "doctor",
    "physio",
    "lab",
    "lab_manager",
    "pharmacy",
    "inventory",
    "accountant",
    "patient",
    "patient2",
    "patient3",
  ]) {
    const [u] = await query(
      "INSERT INTO users(name,email,password_hash,role,must_change_password) VALUES($1,$2,$3,$4,false) RETURNING *",
      [
        "Test " + role,
        role + "@example.test",
        hashPassword(password),
        role.startsWith("patient") ? "patient" : role,
      ],
    );
    actors[role] = { user: u, agent: request.agent(app) };
  }
  const [p] = await query(
    "INSERT INTO patients(name,phone,date_of_birth,gender,consent_at,user_id,whatsapp_consent,phone_verified_at) VALUES('Test patient','919111111111','1990-01-01','unspecified',now(),$1,true,now()) RETURNING *",
    [actors.patient.user.id],
  );
  f.patient = p;
  const [p2] = await query(
    "INSERT INTO patients(name,phone,date_of_birth,gender,consent_at,user_id) VALUES('Other patient','919222222222','1991-01-01','unspecified',now(),$1) RETURNING *",
    [actors.patient2.user.id],
  );
  f.patient2 = p2;
  const [p3] = await query(
    "INSERT INTO patients(name,phone,date_of_birth,gender,consent_at,user_id) VALUES('Third synthetic patient','910000000003','1991-02-02','unspecified',now(),$1) RETURNING *",
    [actors.patient3.user.id],
  );
  f.patient3 = p3;
  for (const role of Object.keys(actors)) {
    const path = role.startsWith("patient")
      ? "/patient/auth/login"
      : "/auth/login";
    const r = ok(
      await call(null, "post", path, {
        email: role + "@example.test",
        password,
      }),
    );
    const login = ok(
      await actors[role].agent
        .post("/api" + path)
        .set("Origin", origin)
        .send({ email: role + "@example.test", password }),
    );
    actors[role].csrf = login.csrfToken;
  }
  [f.doctor] = await query(
    "INSERT INTO doctors(name,qualification,specialization,consultation_fee_paise,user_id,can_edit_fee) VALUES('Test clinician','Test qualification','General medicine',50000,$1,true) RETURNING *",
    [actors.doctor.user.id],
  );
  f.day = dayIST(new Date(Date.now() + 86400000));
  f.nextDay = dayIST(new Date(Date.now() + 2 * 86400000));
  [f.test] = await query(
    "INSERT INTO lab_tests(code,name,sample_type,price_paise,home_collection) VALUES('T-ONE','Test analyte','Blood',10000,true) RETURNING *",
  );
  [f.item] = await query(
    "INSERT INTO inventory_items(sku,name,kind,selling_price_paise,reorder_level,home_delivery,web_published) VALUES('T-MED','Test medicine','medicine',2000,5,true,true) RETURNING *",
  );
  [f.supplier] = await query(
    "INSERT INTO suppliers(name) VALUES('Test supplier') RETURNING *",
  );
});
after(close);
test("public catalog is dynamic and contains no private doctor links or fake records", async () => {
  const c = ok(await call(null, "get", "/public/catalog"));
  assert.equal(c.doctors.length, 1);
  assert.equal(c.doctors[0].user_id, undefined);
  assert.equal(c.settings.doctor_discount_bps, undefined);
  assert.equal(c.settings.AUTH_SECRET, undefined);
  assert.equal(
    (await query("SELECT count(*) AS n FROM alert_definitions"))[0].n,
    81,
  );
});
test("authentication, role checks, CSRF and origin restrictions reject unauthorized access", async () => {
  assert.equal((await call(null, "get", "/patients")).status, 401);
  assert.equal((await call("pharmacy", "get", "/admin/users")).status, 403);
  assert.equal((await call("patient", "get", "/admin/analytics")).status, 403);
  assert.equal(
    (
      await actors.owner.agent
        .post("/api/admin/users")
        .set("Origin", origin)
        .send({})
    ).status,
    403,
  );
  assert.equal(
    (
      await actors.owner.agent
        .post("/api/admin/users")
        .set("Origin", "https://evil.test")
        .set("X-CSRF-Token", actors.owner.csrf)
        .send({})
    ).status,
    403,
  );
  assert.equal(
    (await call(null, "get", "/health")).headers["x-content-type-options"],
    "nosniff",
  );
  assert.equal(
    (await call(null, "get", "/health")).headers["x-powered-by"],
    undefined,
  );
});
test("online booking and reception share a locked slot, and a bill exists before any token", async () => {
  const slot = await makeSlot(f.day, 0);
  const results = await Promise.all([
    call("patient", "post", "/patient/appointments", {
      slot_id: Number(slot.id),
      reason: "Checkup",
    }),
    call("receptionist", "post", "/appointments", {
      slot_id: Number(slot.id),
      patient_id: Number(f.patient.id),
      name: f.patient.name,
      phone: f.patient.phone,
      date_of_birth: "1990-01-01",
      gender: "unspecified",
      reason: "Checkup",
      consent: true,
    }),
  ]);
  assert.deepEqual(results.map((r) => r.status).sort(), [201, 409]);
  f.booking = results.find((r) => r.status === 201).body;
  assert.ok(f.booking.invoice_id);
  assert.equal((await query("SELECT count(*) AS n FROM queue_tokens"))[0].n, 0);
  assert.equal(
    (
      await call("receptionist", "patch", "/appointments/" + f.booking.id, {
        status: "confirmed",
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await call("receptionist", "patch", "/appointments/" + f.booking.id, {
        status: "arrived",
      })
    ).status,
    409,
  );
});
test("partial payments never issue a token; full payment issues exactly one token even on retry", async () => {
  ok(await pay(f.booking.invoice_id, "owner", 20000), 201);
  assert.equal((await query("SELECT count(*) AS n FROM queue_tokens"))[0].n, 0);
  const key = randomUUID();
  ok(await pay(f.booking.invoice_id, "owner", 30000, key), 201);
  ok(await pay(f.booking.invoice_id, "owner", 30000, key), 201);
  const tokens = await query("SELECT * FROM queue_tokens");
  assert.equal(tokens.length, 1);
  assert.equal(tokens[0].number, 1);
  assert.equal(tokens[0].service_date, f.day);
  assert.equal(
    (await pay(f.booking.invoice_id, "owner", 30001, key)).status,
    409,
  );
  ok(
    await call("receptionist", "patch", "/appointments/" + f.booking.id, {
      status: "arrived",
    }),
  );
});
test("same-day tokens stay unique and the next visit date starts at one", async () => {
  const s = await makeSlot(f.day, 20),
    a = await book("patient", s);
  ok(await pay(a.invoice_id), 201);
  const n = await makeSlot(f.nextDay, 0),
    b = await book("patient", n);
  ok(await pay(b.invoice_id), 201);
  const t = await query(
    "SELECT number,service_date FROM queue_tokens ORDER BY id",
  );
  assert.deepEqual(
    t.map((x) => x.number),
    [1, 2, 1],
  );
  const slots = await Promise.all(
    [40, 60, 80, 100].map((n) => makeSlot(f.day, n)),
  );
  const bookings = [];
  for (const slot of slots) bookings.push(await book("patient", slot));
  const r = await Promise.all(bookings.map((a) => pay(a.invoice_id)));
  r.forEach((x) => ok(x, 201));
  const nums = (
    await query("SELECT number FROM queue_tokens WHERE service_date=$1", [
      f.day,
    ])
  ).map((t) => t.number);
  assert.equal(new Set(nums).size, nums.length);
});
test("patients cannot read another patient’s bills, reports, documents or admin data", async () => {
  assert.equal(
    (await call("patient2", "get", "/patient/bills/" + f.booking.invoice_id))
      .status,
    404,
  );
  assert.equal(
    ok(await call("patient2", "get", "/patient/appointments")).length,
    0,
  );
  assert.equal((await call("patient", "get", "/catalog")).status, 403);
});
test("local QR reference remains pending until verified; duplicate references cannot be reused", async () => {
  const b = await book("patient", await makeSlot(f.day, 120));
  const p = ok(
    await call(
      "patient",
      "post",
      `/patient/bills/${b.invoice_id}/submit-payment`,
      { reference: "UTRTEST12345", amount_paise: 50000 },
    ),
    201,
  );
  assert.equal(
    (
      await query(
        "SELECT count(*) AS n FROM queue_tokens WHERE invoice_id=$1",
        [b.invoice_id],
      )
    )[0].n,
    0,
  );
  assert.equal(
    (
      await call("patient", "post", `/payment-submissions/${p.id}/review`, {
        approved: true,
        note: "paid",
      })
    ).status,
    403,
  );
  ok(
    await call("receptionist", "post", `/payment-submissions/${p.id}/review`, {
      approved: true,
      note: "Verified settlement in clinic account",
    }),
  );
  assert.equal(
    (
      await query(
        "SELECT count(*) AS n FROM queue_tokens WHERE invoice_id=$1",
        [b.invoice_id],
      )
    )[0].n,
    1,
  );
  assert.equal(
    (
      await call(
        "receptionist",
        "post",
        `/payment-submissions/${p.id}/review`,
        { approved: true, note: "Verified again" },
      )
    ).status,
    409,
  );
});
test("doctor fee permission updates public prices but preserves existing invoice amounts", async () => {
  ok(
    await call("doctor", "patch", "/doctors/" + f.doctor.id + "/fee", {
      consultation_fee_paise: 60000,
    }),
  );
  const c = ok(await call(null, "get", "/public/catalog"));
  assert.equal(Number(c.doctors[0].consultation_fee_paise), 60000);
  assert.equal(
    Number(
      (
        await query("SELECT total_paise FROM invoices WHERE id=$1", [
          f.booking.invoice_id,
        ])
      )[0].total_paise,
    ),
    50000,
  );
  ok(
    await call("doctor", "patch", "/doctors/" + f.doctor.id + "/fee", {
      consultation_fee_paise: 50000,
    }),
  );
});
test("clinical access is scoped; consultation requires signed notes before completion", async () => {
  ok(
    await call("doctor", "patch", "/appointments/" + f.booking.id, {
      status: "in_consultation",
    }),
  );
  assert.equal(
    (
      await call("doctor", "patch", "/appointments/" + f.booking.id, {
        status: "completed",
      })
    ).status,
    409,
  );
  f.encounter = ok(
    await call("doctor", "post", "/encounters", {
      appointment_id: Number(f.booking.id),
      complaint: "Recorded test complaint",
      diagnosis: "Recorded test diagnosis",
      sign: true,
    }),
    201,
  );
  ok(
    await call("doctor", "patch", "/appointments/" + f.booking.id, {
      status: "completed",
    }),
  );
  assert.equal(
    (
      await query("SELECT status FROM queue_tokens WHERE appointment_id=$1", [
        f.booking.id,
      ])
    )[0].status,
    "done",
  );
  assert.equal(
    (await call("physio", "get", "/encounters/" + f.booking.id)).status,
    403,
  );
});
test("lab report requires a different reviewer and full payment; patients see no draft results", async () => {
  f.lab = ok(
    await call("patient", "post", "/patient/lab-orders", {
      test_ids: [Number(f.test.id)],
      collection_mode: "clinic",
    }),
    201,
  );
  ok(
    await call("lab", "patch", "/lab-orders/" + f.lab.id, {
      status: "collected",
    }),
  );
  ok(
    await call("lab", "patch", "/lab-orders/" + f.lab.id, {
      status: "processing",
    }),
  );
  const [item] = await query(
    "SELECT id FROM lab_order_items WHERE order_id=$1",
    [f.lab.id],
  );
  ok(
    await call("lab", "patch", "/lab-orders/" + f.lab.id, {
      status: "awaiting_review",
      results: [
        {
          id: Number(item.id),
          result: "4.2",
          units: "unit",
          reference_range: "1–5",
          flag: "normal",
        },
      ],
    }),
  );
  assert.equal(
    (
      await call("lab_manager", "patch", "/lab-orders/" + f.lab.id, {
        status: "released",
      })
    ).status,
    409,
  );
  assert.equal(
    ok(await call("patient", "get", "/patient/reports"))[0].items[0].result,
    undefined,
  );
  ok(await pay(f.lab.invoice_id, "receptionist", 10000), 201);
  assert.equal(
    (
      await call("lab", "patch", "/lab-orders/" + f.lab.id, {
        status: "released",
      })
    ).status,
    403,
  );
  ok(
    await call("lab_manager", "patch", "/lab-orders/" + f.lab.id, {
      status: "released",
    }),
  );
  assert.equal(
    ok(await call("patient", "get", "/patient/reports"))[0].items[0].result,
    "4.2",
  );
});
test("home collection capacity is locked; unsupported time cannot be booked", async () => {
  const starts = f.nextDay + "T10:00:00+05:30",
    ends = f.nextDay + "T11:00:00+05:30";
  const slot = ok(
    await call("owner", "post", "/ops/collection-slots", {
      starts_at: starts,
      ends_at: ends,
      capacity: 1,
    }),
    201,
  );
  const body = {
    test_ids: [Number(f.test.id)],
    collection_mode: "home",
    collection_address: "Test address for collection",
    collection_slot_id: Number(slot.id),
  };
  ok(await call("patient", "post", "/patient/lab-orders", body), 201);
  assert.equal(
    (await call("patient2", "post", "/patient/lab-orders", body)).status,
    409,
  );
});
test("stock cannot be added without a supplier bill; private files reject active formats", async () => {
  assert.equal(
    (await call("pharmacy", "post", "/inventory/receive", {})).status,
    409,
  );
  assert.equal(
    (
      await call("inventory", "post", "/inventory/adjust", {
        batch_id: 1,
        quantity: 5,
        reason: "add",
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await call("pharmacy", "post", "/documents", {
        purpose: "supplier_bill",
        filename: "bad.svg",
        data: Buffer.from('<svg onload="evil()"/>').toString("base64"),
      })
    ).status,
    400,
  );
  const doc = ok(
    await call("pharmacy", "post", "/documents", {
      purpose: "supplier_bill",
      filename: "supplier.pdf",
      data: Buffer.from("%PDF-1.4\nTest fixture").toString("base64"),
    }),
    201,
  );
  f.document = doc;
  assert.equal(
    (await call("patient", "get", "/documents/" + doc.id)).status,
    403,
  );
  f.purchase = ok(
    await call("pharmacy", "post", "/purchases", {
      supplier_id: Number(f.supplier.id),
      bill_number: "TEST-BILL-1",
      bill_date: today(),
      due_date: today(),
      document_id: Number(doc.id),
      lines: [
        {
          item_id: Number(f.item.id),
          batch_no: "BATCH-TEST",
          expires_on: dayIST(new Date(Date.now() + 10 * 86400000)),
          quantity: 20,
          cost_price_paise: 1000,
          selling_price_paise: 2100,
        },
      ],
    }),
    201,
  );
  assert.equal(
    Number(ok(await call(null, "get", "/public/medicines"))[0].sellable_stock),
    20,
  );
});
function today() {
  return dayIST();
}
test("supplier balances reject overpayment and duplicate supplier bills", async () => {
  const body = {
    amount_paise: 20001,
    method: "cash",
    reference: "",
    idempotency_key: randomUUID(),
  };
  assert.equal(
    (
      await call(
        "owner",
        "post",
        "/purchases/" + f.purchase.id + "/payments",
        body,
      )
    ).status,
    409,
  );
  body.amount_paise = 10000;
  ok(
    await call(
      "owner",
      "post",
      "/purchases/" + f.purchase.id + "/payments",
      body,
    ),
    201,
  );
  ok(
    await call(
      "owner",
      "post",
      "/purchases/" + f.purchase.id + "/payments",
      body,
    ),
    201,
  );
  assert.equal(
    Number(
      (
        await query("SELECT balance_paise FROM purchase_balances WHERE id=$1", [
          f.purchase.id,
        ])
      )[0].balance_paise,
    ),
    10000,
  );
});
test("pharmacy cart, wishlist, accepted stock and payment-gated delivery stay connected", async () => {
  ok(
    await call("patient", "put", "/patient/wishlist/" + f.item.id, {
      saved: true,
    }),
  );
  assert.equal(ok(await call("patient", "get", "/patient/wishlist")).length, 1);
  ok(
    await call("patient", "put", "/patient/cart/" + f.item.id, { quantity: 2 }),
  );
  f.order = ok(
    await call("patient", "post", "/patient/orders", {
      delivery_mode: "delivery",
      delivery_address: "Test complete delivery address",
      request_key: randomUUID(),
    }),
    201,
  );
  const accepted = ok(
    await call("pharmacy", "post", `/pharmacy/orders/${f.order.id}/action`, {
      action: "accept",
      note: "Checked items",
    }),
  );
  assert.ok(accepted.invoice_id);
  assert.equal(
    Number(
      (
        await query("SELECT quantity FROM inventory_batches WHERE item_id=$1", [
          f.item.id,
        ])
      )[0].quantity,
    ),
    18,
  );
  assert.equal(
    (
      await call("pharmacy", "post", `/pharmacy/orders/${f.order.id}/action`, {
        action: "packing",
        note: "Prepare parcel",
      })
    ).status,
    409,
  );
  ok(await pay(accepted.invoice_id, "pharmacy", 4200), 201);
  for (const action of ["packing", "out_for_delivery", "delivered"])
    ok(
      await call("pharmacy", "post", `/pharmacy/orders/${f.order.id}/action`, {
        action,
        note: "Recorded " + action,
        tracking_reference: "TEST-TRACK",
      }),
    );
  assert.equal(
    ok(await call("patient", "get", "/patient/orders"))[0].status,
    "delivered",
  );
  assert.equal(ok(await call("patient2", "get", "/patient/orders")).length, 0);
});
test("stock expiry and supplier due reminders are idempotent per day", async () => {
  await maintenance();
  await maintenance();
  const codes = await query(
    "SELECT code,count(*) AS n FROM alerts WHERE code IN ('stock_expiring','supplier_due') GROUP BY code",
  );
  assert.ok(codes.some((x) => x.code === "stock_expiring"));
  assert.ok(codes.every((x) => Number(x.n) === 1));
});
test("paid refreshment sales update stock and can be retrieved as walk-in bills", async () => {
  const item = ok(
    await call("owner", "post", "/ops/catalog/refreshments", {
      name: "Test refreshment",
      price_paise: 1000,
      stock: 5,
      active: true,
      image_url: catalogPhoto,
    }),
  );
  const sale = ok(
    await call("receptionist", "post", "/refreshments/sales", {
      items: [{ id: Number(item.id), quantity: 2 }],
      method: "cash",
      reference: "",
      idempotency_key: randomUUID(),
    }),
    201,
  );
  assert.equal(
    ok(await call("receptionist", "get", "/invoices/" + sale.id)).invoice
      .payment_status,
    "paid",
  );
  assert.equal(
    ok(await call("receptionist", "get", "/refreshments"))[0].stock,
    3,
  );
});
test("refreshment retries reserve one invoice and decrement stock once for both complimentary and paid sales", async () => {
  for (const price of [0, 1000]) {
    const item = ok(
      await call("owner", "post", "/ops/catalog/refreshments", {
        name: "Retry fixture " + price,
        price_paise: price,
        stock: 4,
        active: true,
        image_url: catalogPhoto,
      }),
    );
    const sale = {
      items: [{ id: item.id, quantity: 1 }],
      method: "cash",
      idempotency_key: randomUUID(),
      expected_total_paise: price,
    };
    const endpoint = "/refreshments/sales";
    const incorrectTotal = await call("receptionist", "post", endpoint, {
      ...sale,
      expected_total_paise: price + 1,
    });
    assert.equal(incorrectTotal.status, 409);
    assert.match(incorrectTotal.body.error, /total changed/);
    assert.equal(
      (await query("SELECT stock FROM refreshments WHERE id=$1", [item.id]))[0]
        .stock,
      4,
    );
    assert.equal(
      (
        await query(
          "SELECT count(*) AS n FROM refreshment_sale_requests WHERE request_key=$1",
          [sale.idempotency_key],
        )
      )[0].n,
      0,
    );

    const results = await Promise.all([
      call("receptionist", "post", endpoint, sale),
      call("receptionist", "post", endpoint, sale),
    ]);
    assert.deepEqual(results.map((r) => r.status).sort(), [201, 409]);
    const invoice = results.find((r) => r.status === 201).body;
    assert.equal(
      (await call("receptionist", "post", endpoint, sale)).status,
      409,
    );
    assert.equal(
      (await query("SELECT stock FROM refreshments WHERE id=$1", [item.id]))[0]
        .stock,
      3,
    );
    assert.deepEqual(
      await query(
        "SELECT invoice_id FROM refreshment_sale_items WHERE refreshment_id=$1",
        [item.id],
      ),
      [{ invoice_id: invoice.id }],
    );
    assert.equal(
      Number(
        (
          await query(
            "SELECT count(*) AS n FROM payments WHERE invoice_id=$1",
            [invoice.id],
          )
        )[0].n,
      ),
      price ? 1 : 0,
    );
  }
});
test("refreshment POS checks UPI reference, full payment, stale totals and atomic stock updates", async () => {
  const item = ok(
    await call("owner", "post", "/ops/catalog/refreshments", {
      name: "Counter UPI fixture",
      price_paise: 2250,
      stock: 3,
      active: true,
      image_url: catalogPhoto,
    }),
  );
  const base = {
    items: [{ id: item.id, quantity: 2 }],
    method: "upi",
    idempotency_key: randomUUID(),
    expected_total_paise: 4500,
  };
  assert.equal(
    (await call("receptionist", "post", "/refreshments/sales", base)).status,
    400,
  );
  assert.equal(
    (await query("SELECT stock FROM refreshments WHERE id=$1", [item.id]))[0]
      .stock,
    3,
  );
  const bad = await call("receptionist", "post", "/refreshments/sales", {
    ...base,
    reference: "UPI-TEST-PAID",
    expected_total_paise: 1,
  });
  assert.equal(bad.status, 409);
  assert.equal(
    (await query("SELECT stock FROM refreshments WHERE id=$1", [item.id]))[0]
      .stock,
    3,
  );
  const paid = ok(
    await call("receptionist", "post", "/refreshments/sales", {
      ...base,
      reference: "UPI-TEST-PAID",
    }),
    201,
  );
  assert.equal(
    (await query("SELECT stock FROM refreshments WHERE id=$1", [item.id]))[0]
      .stock,
    1,
  );
  const [payment] = await query(
    "SELECT amount_paise,method,reference FROM payments WHERE invoice_id=$1",
    [paid.id],
  );
  assert.equal(Number(payment.amount_paise), 4500);
  assert.equal(payment.method, "upi");
  assert.equal(payment.reference, "UPI-TEST-PAID");
  const insufficient = await call(
    "receptionist",
    "post",
    "/refreshments/sales",
    {
      items: [{ id: item.id, quantity: 2 }],
      method: "cash",
      idempotency_key: randomUUID(),
      expected_total_paise: 4500,
    },
  );
  assert.equal(insufficient.status, 409);
  assert.match(insufficient.body.error, /Only 1 unit/);
  assert.equal(
    (await query("SELECT stock FROM refreshments WHERE id=$1", [item.id]))[0]
      .stock,
    1,
  );
});
test("Owner manages refreshments while reception sells and owner reports reconcile", async () => {
  const catalog = "/ops/catalog/refreshments";
  const overview = "/refreshments/overview";
  const product = {
    name: "Counter permissions fixture",
    price_paise: 2500,
    stock: 8,
    active: true,
    image_url: catalogPhoto,
  };
  const staffId = actors.receptionist.user.id;
  ok(
    await call("owner", "patch", "/admin/users/" + staffId, {
      page_access: { refreshments: "read" },
    }),
  );
  try {
    assert.equal(
      (await call("receptionist", "post", catalog, product)).status,
      403,
    );
    ok(
      await call("owner", "patch", "/admin/users/" + staffId, {
        page_access: { refreshments: "write" },
      }),
    );
    assert.equal(
      (await call("receptionist", "get", "/refreshments")).status,
      403,
    );
    assert.equal(
      (await call("receptionist", "post", catalog, product)).status,
      403,
    );
    const row = ok(await call("owner", "post", catalog, product));
    assert.equal(row.image_url, catalogPhoto);
    assert.equal(
      (await call("receptionist", "put", catalog + "/" + row.id, product))
        .status,
      403,
    );
    assert.equal((await call("receptionist", "get", overview)).status, 403);
    const readReport = async () => ok(await call("owner", "get", overview));
    const before = await readReport();
    assert.equal(before.products.find((p) => p.id === row.id).stock, 8);
    const sale = {
      items: [{ id: row.id, quantity: 3 }],
      method: "cash",
      idempotency_key: randomUUID(),
    };
    assert.equal(
      (await call("owner", "post", "/refreshments/sales", sale)).status,
      403,
    );
    ok(await call("receptionist", "post", "/refreshments/sales", sale), 201);
    const after = await readReport();
    assert.equal(after.units_sold, before.units_sold + 3);
    assert.equal(after.sale_count, before.sale_count + 1);
    assert.equal(after.gross_sales_paise, before.gross_sales_paise + 7500);
    assert.equal(after.collected_paise, before.collected_paise + 7500);
    assert.equal(after.stock_on_hand, before.stock_on_hand - 3);
    const recorded = after.products.find((p) => p.id === row.id);
    assert.equal(recorded.stock, 5);
    assert.equal(recorded.units_sold, 3);
    assert.equal(
      (
        await call("owner", "put", catalog + "/" + row.id, {
          ...product,
          expected_stock: 8,
        })
      ).status,
      409,
    );
    ok(
      await call("owner", "put", catalog + "/" + row.id, {
        ...product,
        stock: 5,
        active: false,
        expected_stock: 5,
      }),
    );
    assert.equal(
      (await readReport()).products.find((p) => p.id === row.id).units_sold,
      3,
    );
    assert.equal(
      ok(
        await call("owner", "get", overview + "?from=2000-01-01&to=2000-01-02"),
      ).units_sold,
      0,
    );
    assert.equal(
      (await call("owner", "get", overview + "?from=2000-01-02&to=2000-01-01"))
        .status,
      400,
    );
  } finally {
    ok(
      await call("owner", "patch", "/admin/users/" + staffId, {
        page_access: {},
      }),
    );
  }
});
test("doctor buyer discount is server controlled and tracked separately from referral", async () => {
  await query("UPDATE clinic_settings SET doctor_discount_bps=1000 WHERE id=1");
  const inv = ok(
    await call("pharmacy", "post", "/pharmacy/doctor-sale", {
      patient_id: Number(f.patient.id),
      buyer_doctor_id: Number(f.doctor.id),
      items: [{ item_id: Number(f.item.id), quantity: 1 }],
    }),
    201,
  );
  assert.equal(Number(inv.discount_paise), 210);
  assert.equal(
    Number(
      (
        await query("SELECT buyer_doctor_id FROM invoices WHERE id=$1", [
          inv.id,
        ])
      )[0].buyer_doctor_id,
    ),
    Number(f.doctor.id),
  );
});
test("reports and dashboards expose actual aggregates for authorized roles only", async () => {
  const data = ok(await call("owner", "get", "/ops/analytics"));
  assert.ok(data.sales.length > 0);
  assert.equal((await call("doctor", "get", "/ops/analytics")).status, 403);
  const crm = ok(await call("doctor", "get", "/doctor/crm?date=" + f.day));
  assert.equal(Number(crm.stats.completed), 1);
  assert.equal(Number(crm.stats.received_paise), 0); // Receipt date differs from scheduled visit date.
});
test("WhatsApp jobs remain unsent without credentials; consent revocation cancels pending messages", async () => {
  assert.ok((await query("SELECT id FROM notification_outbox")).length > 0);
  await deliverNotifications();
  assert.equal(
    (
      await query(
        "SELECT count(*) AS n FROM notification_outbox WHERE status='sent'",
      )
    )[0].n,
    0,
  );
  ok(
    await call("patient", "patch", "/patient/profile", {
      address: "",
      emergency_contact: "",
      whatsapp_consent: false,
    }),
  );
  assert.equal(
    (
      await query(
        "SELECT count(*) AS n FROM notification_outbox WHERE patient_id=$1 AND status='pending'",
        [f.patient.id],
      )
    )[0].n,
    0,
  );
});
test("signed webhook validation rejects forged provider requests", async () => {
  assert.equal(
    (
      await request(app)
        .post("/api/webhooks/razorpay")
        .send({ event: "payment.captured" })
    ).status,
    403,
  );
  assert.equal(
    (await request(app).post("/api/webhooks/whatsapp").send({})).status,
    403,
  );
});
test("OTP attempt limits and consumed challenges cannot be replayed", async () => {
  const cid = "a".repeat(64),
    phone = "919333333333";
  await query(
    "INSERT INTO otp_challenges(id,phone,code_hash,expires_at) VALUES($1,$2,$3,now()+interval '5 minutes')",
    [cid, phone, hash(cid + "123456")],
  );
  const body = {
    name: "New verified patient",
    phone,
    date_of_birth: "1995-01-01",
    gender: "unspecified",
    email: "new@example.test",
    password,
    challenge_id: cid,
    code: "000000",
    consent: true,
    whatsapp_consent: false,
  };
  assert.equal(
    (await call(null, "post", "/patient/auth/register", body)).status,
    400,
  );
  assert.equal(
    (await query("SELECT attempts FROM otp_challenges WHERE id=$1", [cid]))[0]
      .attempts,
    1,
  );
  body.code = "123456";
  ok(await call(null, "post", "/patient/auth/register", body));
  assert.equal(
    (await call(null, "post", "/patient/auth/register", body)).status,
    400,
  );
});

test("cancelled and expired unpaid visits are voided and cannot collect payment", async () => {
  const b = await book("patient", await makeSlot(f.nextDay, 200));
  ok(
    await call(
      "patient",
      "post",
      "/patient/appointments/" + b.id + "/cancel",
      {},
    ),
  );
  const bill = ok(
    await call("patient", "get", "/patient/bills/" + b.invoice_id),
  ).invoice;
  assert.equal(bill.payment_status, "void");
  assert.equal(Number(bill.balance_paise), 0);
  assert.equal((await pay(b.invoice_id)).status, 404);
  const held = await book("patient", await makeSlot(f.nextDay, 210));
  await query(
    "UPDATE appointments SET hold_expires_at=now()-interval '1 minute' WHERE id=$1",
    [held.id],
  );
  await maintenance();
  assert.equal(
    (
      await query("SELECT payment_status FROM invoice_balances WHERE id=$1", [
        held.invoice_id,
      ])
    )[0].payment_status,
    "void",
  );
  const partial = await book("patient", await makeSlot(f.nextDay, 220));
  ok(await pay(partial.invoice_id, "owner", 10000), 201);
  ok(
    await call("receptionist", "patch", "/appointments/" + partial.id, {
      status: "cancelled",
    }),
  );
  assert.equal(
    (
      await query(
        "SELECT count(*) AS n FROM alerts WHERE code='refund_review' AND entity_id=$1",
        [String(partial.invoice_id)],
      )
    )[0].n,
    1,
  );
  ok(
    await call(
      "owner",
      "post",
      "/invoices/" + partial.invoice_id + "/payments",
      {
        amount_paise: 10000,
        kind: "refund",
        method: "cash",
        reference: "",
        reason: "Cancelled visit refund paid",
        idempotency_key: randomUUID(),
      },
    ),
    201,
  );
  assert.equal(
    (
      await query("SELECT payment_status FROM invoice_balances WHERE id=$1", [
        partial.invoice_id,
      ])
    )[0].payment_status,
    "void",
  );
});
test("partner report attachments remain private until independent review and payment", async () => {
  const lab = ok(
    await call("patient", "post", "/patient/lab-orders", {
      test_ids: [Number(f.test.id)],
      collection_mode: "clinic",
    }),
    201,
  );
  const doc = ok(
    await call("lab", "post", "/documents", {
      purpose: "lab_attachment",
      filename: "partner.pdf",
      patient_id: Number(f.patient.id),
      data: Buffer.from("%PDF-1.4\nTest attachment").toString("base64"),
    }),
    201,
  );
  ok(
    await call("lab", "post", "/lab-orders/" + lab.id + "/report-document", {
      document_id: Number(doc.id),
    }),
  );
  assert.equal(
    (await call("patient", "get", "/documents/" + doc.id)).status,
    403,
  );
  assert.equal(
    (await call("patient2", "get", "/documents/" + doc.id)).status,
    403,
  );
  assert.equal(
    (
      await call(
        "lab",
        "post",
        "/lab-orders/" + f.lab.id + "/report-document",
        { document_id: Number(doc.id) },
      )
    ).status,
    409,
  );
  assert.equal(
    ok(await call("patient", "get", "/patient/reports")).find(
      (x) => x.id === lab.id,
    ).report_document_id,
    null,
  );
});
test("a valid captured payment webhook records once, verifies amount and issues one token", async () => {
  const b = await book("patient", await makeSlot(f.nextDay, 240));
  await query(
    "INSERT INTO payment_provider_orders(provider_order_id,invoice_id,amount_paise) VALUES($1,$2,$3)",
    ["order_test_only", b.invoice_id, 50000],
  );
  process.env.RAZORPAY_WEBHOOK_SECRET = "webhook-test-only";
  const payload = JSON.stringify({
    event: "payment.captured",
    payload: {
      payment: {
        entity: {
          id: "pay_test_only",
          order_id: "order_test_only",
          status: "captured",
          currency: "INR",
          method: "upi",
          amount: 50000,
        },
      },
    },
  });
  const sign = createHmac("sha256", process.env.RAZORPAY_WEBHOOK_SECRET)
    .update(payload)
    .digest("hex");
  for (let i = 0; i < 2; i++)
    ok(
      await request(app)
        .post("/api/webhooks/razorpay")
        .set("Content-Type", "application/json")
        .set("x-razorpay-signature", sign)
        .send(payload),
    );
  assert.equal(
    (
      await query(
        "SELECT count(*) AS n FROM queue_tokens WHERE invoice_id=$1",
        [b.invoice_id],
      )
    )[0].n,
    1,
  );
  assert.equal(
    (
      await query("SELECT count(*) AS n FROM payments WHERE invoice_id=$1", [
        b.invoice_id,
      ])
    )[0].n,
    1,
  );
  delete process.env.RAZORPAY_WEBHOOK_SECRET;
});
test("WhatsApp authentication request includes the code in both body and copy-code button", async () => {
  const { sendTemplate } = await import("../src/whatsapp.js");
  const original = globalThis.fetch;
  let sent;
  process.env.WHATSAPP_ACCESS_TOKEN = "test-only";
  process.env.WHATSAPP_PHONE_NUMBER_ID = "123";
  process.env.WHATSAPP_API_VERSION = "v99.0";
  process.env.WHATSAPP_TEMPLATES_JSON = JSON.stringify({
    auth_otp: { name: "test_only", language: "en" },
  });
  globalThis.fetch = async (url, options) => {
    sent = JSON.parse(options.body);
    return { ok: true, json: async () => ({ messages: [{ id: "mock-id" }] }) };
  };
  try {
    assert.equal(
      await sendTemplate("9111111111", "auth_otp", ["123456"]),
      "mock-id",
    );
    assert.equal(sent.to, "919111111111");
    assert.equal(sent.template.components[0].parameters[0].text, "123456");
    assert.equal(sent.template.components[1].parameters[0].text, "123456");
  } finally {
    globalThis.fetch = original;
    for (const k of [
      "WHATSAPP_ACCESS_TOKEN",
      "WHATSAPP_PHONE_NUMBER_ID",
      "WHATSAPP_API_VERSION",
      "WHATSAPP_TEMPLATES_JSON",
    ])
      delete process.env[k];
  }
});
test("laboratory lookup supports exact patient identifiers before creating a lab order", async () => {
  const r = ok(await call("lab", "get", "/patients?q=" + f.patient2.phone));
  assert.ok(r.rows.some((p) => Number(p.id) === Number(f.patient2.id)));
});

test("patient sign-in can replace an existing staff session without stale-CSRF failure", async () => {
  const agent = request.agent(app);
  ok(
    await agent
      .post("/api/auth/login")
      .set("Origin", origin)
      .send({ email: "inventory@example.test", password }),
  );
  const patient = ok(
    await agent
      .post("/api/patient/auth/login")
      .set("Origin", origin)
      .send({ email: "patient@example.test", password }),
  );
  assert.equal(patient.user.role, "patient");
  assert.equal((await agent.get("/api/catalog")).status, 403);
});

test("partial appointment refund keeps the booking and token active until a separate cancellation", async () => {
  const b = await book("patient", await makeSlot(f.nextDay, 300));
  ok(await pay(b.invoice_id, "owner", 50000), 201);
  const [before] = await query("SELECT status FROM appointments WHERE id=$1", [
    b.id,
  ]);
  const [queueBefore] = await query(
    "SELECT id,status FROM queue_tokens WHERE appointment_id=$1",
    [b.id],
  );
  assert.equal(before.status, "confirmed");
  assert.equal(queueBefore.status, "waiting");
  ok(
    await call("owner", "post", `/invoices/${b.invoice_id}/payments`, {
      amount_paise: 5000,
      kind: "refund",
      method: "cash",
      reference: "",
      reason: "QA correction on paid appointment",
      idempotency_key: randomUUID(),
    }),
    201,
  );
  const [after] = await query("SELECT status FROM appointments WHERE id=$1", [
    b.id,
  ]);
  const [queueAfter] = await query(
    "SELECT id,status FROM queue_tokens WHERE appointment_id=$1",
    [b.id],
  );
  const [invoice] = await query(
    "SELECT paid_paise,balance_paise FROM invoice_balances WHERE id=$1",
    [b.invoice_id],
  );
  assert.equal(after.status, "confirmed");
  assert.equal(queueAfter.status, "waiting");
  assert.equal(queueAfter.id, queueBefore.id);
  assert.equal(Number(invoice.paid_paise), 45000);
  assert.equal(Number(invoice.balance_paise), 5000);
  ok(await pay(b.invoice_id, "owner", 5000), 201);
  const [balanced] = await query(
    "SELECT balance_paise FROM invoice_balances WHERE id=$1",
    [b.invoice_id],
  );
  assert.equal(Number(balanced.balance_paise), 0);
  assert.equal(
    (
      await query(
        "SELECT count(*) AS n FROM queue_tokens WHERE appointment_id=$1",
        [b.id],
      )
    )[0].n,
    1,
  );
});

test("anonymous public catalog excludes QA-only clinicians and lab fixtures", async () => {
  const [qaDoctor] = await query(
    "INSERT INTO doctors(name,qualification,specialization,consultation_fee_paise,is_demo) VALUES('QA TEST ONLY clinician','Synthetic','QA',50000,true) RETURNING id",
  );
  const [qaTest] = await query(
    "INSERT INTO lab_tests(code,name,sample_type,price_paise) VALUES('QA-PUBLIC-HIDDEN','QA TEST ONLY lab','Synthetic',1000) RETURNING id",
  );
  const catalog = ok(await call(null, "get", "/public/catalog"));
  assert.ok(!catalog.doctors.some((x) => x.id === qaDoctor.id));
  assert.ok(!catalog.tests.some((x) => x.id === qaTest.id));
  await query("UPDATE doctors SET active=false WHERE id=$1", [qaDoctor.id]);
  await query("UPDATE lab_tests SET active=false WHERE id=$1", [qaTest.id]);
});

test("numbered QA fixtures stay out of guest lists while clinician, lab and pharmacy fixtures remain administrable", async () => {
  const doctor = ok(
    await call("owner", "post", "/admin/catalog/doctors", {
      name: "QA3-DEC05A-Clinician",
      qualification: "Synthetic",
      specialization: "Audit",
      experience_years: 1,
      consultation_fee_paise: 4500,
    }),
    201,
  );
  const lab = ok(
    await call("owner", "post", "/admin/catalog/tests", {
      code: "QA3-DEC05A-LAB",
      name: "Numbered fixture test",
      image_url: catalogPhoto,
      category: "Audit",
      sample_type: "Synthetic",
      turnaround_hours: 2,
      price_paise: 3100,
    }),
    201,
  );
  const med = ok(
    await call("owner", "post", "/admin/catalog/items", {
      sku: "QA3-DEC05A-MED",
      name: "Numbered fixture medicine",
      image_url: catalogPhoto,
      kind: "medicine",
      unit: "pack",
      prescription_required: false,
      selling_price_paise: 1400,
      tax_bps: 0,
      reorder_level: 2,
    }),
    201,
  );
  const staffCatalog = ok(await call("owner", "get", "/catalog"));
  assert.ok(staffCatalog.doctors.some((row) => row.id === doctor.id));
  assert.ok(staffCatalog.tests.some((row) => row.id === lab.id));
  assert.ok(staffCatalog.items.some((row) => row.id === med.id));
  for (const actor of [null, "patient"]) {
    const catalog = ok(await call(actor, "get", "/public/catalog"));
    const medicines = ok(await call(actor, "get", "/public/medicines"));
    assert.ok(catalog.doctors.some((row) => row.id === f.doctor.id));
    assert.ok(catalog.tests.some((row) => row.id === f.test.id));
    assert.ok(medicines.some((row) => row.id === f.item.id));
    assert.ok(!catalog.doctors.some((row) => row.id === doctor.id));
    assert.ok(!catalog.tests.some((row) => row.id === lab.id));
    assert.ok(!medicines.some((row) => row.id === med.id));
  }
});

const catalogCases = [
  {
    type: "departments",
    table: "departments",
    duplicate: true,
    deactivation: true,
    values: {
      name: "QA Department desk",
      description: "Synthetic clinic department",
    },
  },
  {
    type: "doctors",
    table: "doctors",
    deactivation: true,
    values: {
      name: "QA Clinician desk",
      qualification: "Synthetic",
      specialization: "Teaching",
      experience_years: 2,
      consultation_fee_paise: 13000,
    },
  },
  {
    type: "tests",
    table: "lab_tests",
    duplicate: true,
    deactivation: true,
    values: {
      code: "QA-LAB-DESK",
      name: "QA Lab test desk",
      image_url: catalogPhoto,
      category: "Synthetic",
      sample_type: "Sample",
      turnaround_hours: 3,
      price_paise: 3500,
    },
  },
  {
    type: "items",
    table: "inventory_items",
    duplicate: true,
    deactivation: true,
    values: {
      sku: "QA-MED-DESK",
      name: "QA Medicine desk",
      image_url: catalogPhoto,
      kind: "medicine",
      unit: "pack",
      prescription_required: false,
      selling_price_paise: 2500,
      tax_bps: 0,
      reorder_level: 3,
    },
  },
  {
    type: "referrers",
    table: "referrers",
    deactivation: true,
    values: {
      name: "QA Referral desk",
      kind: "other",
      organization: "Synthetic",
    },
  },
  {
    type: "suppliers",
    table: "suppliers",
    values: { name: "QA Supplier desk", email: "synthetic@example.test" },
  },
  {
    type: "programs",
    table: "care_programs",
    deactivation: true,
    values: {
      name: "QA Program desk",
      category: "Synthetic",
      description: "Audit program",
    },
  },
];

for (const { type, table, values, duplicate, deactivation } of catalogCases) {
  test("Admin catalog lifecycle " + type, async () => {
    const path = "/admin/catalog/" + type;
    assert.equal(
      (await call("owner", "post", path, { ...values, name: "" })).status,
      400,
    );
    assert.equal(
      (await call("receptionist", "post", path, values)).status,
      403,
    );
    const record = ok(await call("owner", "post", path, values), 201);
    async function catalogRecord() {
      return ok(await call("owner", "get", "/catalog"))[type].find(
        (row) => row.id === record.id,
      );
    }
    assert.equal((await catalogRecord()).name, values.name);
    if (duplicate)
      assert.equal((await call("owner", "post", path, values)).status, 409);
    const name = values.name + " edited";
    ok(await call("owner", "put", path + "/" + record.id, { ...values, name }));
    assert.equal((await catalogRecord()).name, name);
    const [saved] = await query("SELECT name FROM " + table + " WHERE id=$1", [
      record.id,
    ]);
    assert.equal(saved.name, name);
    if (deactivation) {
      ok(
        await call("owner", "put", path + "/" + record.id, {
          ...values,
          name,
          active: false,
        }),
      );
      assert.equal((await catalogRecord()).active, false);
      const [disabled] = await query(
        "SELECT active FROM " + table + " WHERE id=$1",
        [record.id],
      );
      assert.equal(disabled.active, false);
    }
  });
}

test("Admin registers and searches patients, updates fields, persists and prevents duplicates", async () => {
  const fixture = {
    name: "Synthetic Registry Patient",
    phone: "910000000071",
    date_of_birth: "1990-02-01",
    gender: "unspecified",
    consent: true,
    address: "Synthetic record",
  };
  assert.equal(
    (await call("owner", "post", "/patients", { ...fixture, consent: false }))
      .status,
    400,
  );
  assert.equal(
    (await call("pharmacy", "post", "/patients", fixture)).status,
    403,
  );
  const patient = ok(await call("owner", "post", "/patients", fixture), 201);
  assert.equal((await call("owner", "post", "/patients", fixture)).status, 409);
  const search = "/patients?q=" + encodeURIComponent(patient.patient_no);
  assert.ok(
    ok(await call("owner", "get", search)).rows.some(
      (row) => row.id === patient.id,
    ),
  );
  const updated = {
    ...fixture,
    name: "Synthetic Registry Patient Updated",
    address: "Updated synthetic address",
  };
  ok(await call("owner", "patch", "/patients/" + patient.id, updated));
  assert.equal(
    ok(await call("owner", "get", search)).rows[0].name,
    updated.name,
  );
  assert.equal(
    (await query("SELECT address FROM patients WHERE id=$1", [patient.id]))[0]
      .address,
    updated.address,
  );
});

test("Admin creates a staff account, changes permission, reloads state and disables sign-in", async () => {
  const account = {
    name: "Synthetic Staff Lifecycle",
    email: "lifecycle@example.test",
    password,
    role: "receptionist",
  };
  assert.equal(
    (
      await call("owner", "post", "/admin/users", {
        ...account,
        password: "short",
      })
    ).status,
    400,
  );
  assert.equal(
    (await call("inventory", "post", "/admin/users", account)).status,
    403,
  );
  const user = ok(await call("owner", "post", "/admin/users", account), 201);
  assert.equal(
    (await call("owner", "post", "/admin/users", account)).status,
    409,
  );
  const readUser = async () =>
    ok(await call("owner", "get", "/admin/users")).find(
      (row) => row.id === user.id,
    );
  assert.equal((await readUser()).role, "receptionist");
  ok(
    await call("owner", "patch", "/admin/users/" + user.id, {
      role: "inventory",
    }),
  );
  assert.equal((await readUser()).role, "inventory");
  ok(
    await call("owner", "patch", "/admin/users/" + user.id, { active: false }),
  );
  assert.equal((await readUser()).active, false);
  assert.equal(
    (await query("SELECT active FROM users WHERE id=$1", [user.id]))[0].active,
    false,
  );
  assert.equal(
    (
      await call(null, "post", "/auth/login", {
        email: account.email,
        password,
      })
    ).status,
    401,
  );
});

test("Admin creates an availability range, refreshes the list and blocks a slot", async () => {
  const body = {
    doctor_id: Number(f.doctor.id),
    date: dayIST(new Date(Date.now() + 86400000 * 8)),
    start: "10:00",
    end: "10:30",
    minutes: 10,
  };
  assert.equal(
    (await call("owner", "post", "/slots", { ...body, end: body.start }))
      .status,
    400,
  );
  assert.equal((await call("inventory", "post", "/slots", body)).status, 403);
  const records = ok(await call("owner", "post", "/slots", body), 201);
  assert.equal(records.length, 3);
  assert.deepEqual(ok(await call("owner", "post", "/slots", body), 201), []);
  const slot = records[0];
  const list = "/slots?doctor_id=" + body.doctor_id;
  assert.ok(
    ok(await call("owner", "get", list)).some(
      (row) => row.id === slot.id && row.available,
    ),
  );
  ok(await call("owner", "patch", "/slots/" + slot.id, { available: false }));
  assert.ok(
    ok(await call("owner", "get", list)).some(
      (row) => row.id === slot.id && !row.available,
    ),
  );
  const publicSlots = ok(
    await call(
      null,
      "get",
      "/public/slots?doctor_id=" + body.doctor_id + "&date=" + body.date,
    ),
  );
  assert.ok(!publicSlots.some((row) => row.id === slot.id));
});

test("Notification retry changes an eligible staging record and preserves disabled delivery", async () => {
  const [item] = await query(
    "INSERT INTO notification_outbox(patient_id,phone,event,params,dedupe_key,status) VALUES($1,$2,'appointment_confirmed','{}','blocked-synthetic-retry','blocked') RETURNING id",
    [f.patient.id, f.patient.phone],
  );
  const outbox = ok(await call("owner", "get", "/ops/notifications"));
  assert.ok(
    outbox.rows.some((row) => row.id === item.id && row.status === "blocked"),
  );
  assert.equal(outbox.configured, false);
  const path = "/ops/notifications/" + item.id + "/retry";
  assert.equal((await call("receptionist", "post", path, {})).status, 403);
  ok(await call("owner", "post", path, {}));
  assert.equal((await call("owner", "post", path, {})).status, 409);
  assert.equal(
    ok(await call("owner", "get", "/ops/notifications")).rows.find(
      (row) => row.id === item.id,
    ).status,
    "pending",
  );
  assert.equal(
    (
      await query("SELECT status FROM notification_outbox WHERE id=$1", [
        item.id,
      ])
    )[0].status,
    "pending",
  );
});

test("Scoped physiotherapy worklists and completed sessions reconcile to Patient My Care and bills", async () => {
  assert.deepEqual(ok(await call("physio", "get", "/rehab")), []);
  const [physio] = await query(
    "INSERT INTO doctors(name,qualification,specialization,consultation_fee_paise,user_id) VALUES('Synthetic Physio','Synthetic','Physiotherapy',3100,$1) RETURNING id",
    [actors.physio.user.id],
  );
  const slots = ok(
    await call("physio", "post", "/slots", {
      doctor_id: Number(physio.id),
      date: dayIST(new Date(Date.now() + 86400000 * 9)),
      start: "09:00",
      end: "09:20",
      minutes: 20,
    }),
    201,
  );
  const appointment = await book("patient2", slots[0]);
  ok(await pay(appointment.invoice_id, "accountant", 3100), 201);
  const plan = ok(
    await call("physio", "post", "/rehab", {
      patient_id: Number(f.patient2.id),
      title: "Synthetic mobility plan",
      goals: "Synthetic QA",
      planned_sessions: 1,
      session_fee_paise: 5000,
    }),
    201,
  );
  const session = ok(
    await call("physio", "post", "/rehab/" + plan.id + "/sessions", {
      session_date: today(),
      notes: "Synthetic completed session",
      pain_score: 2,
    }),
    201,
  );
  const myCare = ok(await call("patient2", "get", "/patient/rehab"));
  assert.ok(myCare.some((row) => row.id === plan.id));
  assert.ok(
    ok(await call("patient2", "get", "/patient/bills")).some(
      (row) => row.id === session.invoice_id,
    ),
  );
  const registered = ok(await call("receptionist", "get", "/rehab")).find(
    (row) => row.id === plan.id,
  );
  assert.equal(registered.goals, undefined);
  assert.ok(
    !ok(await call("doctor", "get", "/rehab")).some(
      (row) => row.id === plan.id,
    ),
  );
  assert.equal(
    ok(await call("accountant", "get", "/invoices/" + session.invoice_id))
      .invoice.kind,
    "physio",
  );
});

test("Treating doctor creates a linked prescription; patient, pharmacy, invoice and dashboard agree", async () => {
  const prescription = ok(
    await call("doctor", "post", "/prescriptions", {
      encounter_id: Number(f.encounter.id),
      notes: "Synthetic audit prescription",
      items: [
        {
          item_id: Number(f.item.id),
          dosage: "Synthetic",
          frequency: "Synthetic",
          duration: "Synthetic",
          instructions: "Synthetic workflow fixture",
          quantity: 1,
        },
      ],
    }),
    201,
  );
  const patientId = Number(prescription.patient_id);
  const actor = patientId === Number(f.patient.id) ? "patient" : "patient2";
  assert.ok(
    ok(await call(actor, "get", "/patient/prescriptions")).some(
      (row) => row.id === prescription.id,
    ),
  );
  assert.ok(
    ok(await call("pharmacy", "get", "/prescriptions")).some(
      (row) => row.id === prescription.id,
    ),
  );
  const linkedLab = ok(
    await call("doctor", "post", "/lab-orders", {
      patient_id: patientId,
      encounter_id: Number(f.encounter.id),
      test_ids: [Number(f.test.id)],
    }),
    201,
  );
  assert.equal(Number(linkedLab.encounter_id), Number(f.encounter.id));
  assert.ok(
    ok(await call(actor, "get", "/patient/reports")).some(
      (row) => row.id === linkedLab.id,
    ),
  );
  assert.ok(
    ok(await call(actor, "get", "/patient/bills")).some(
      (row) => row.id === linkedLab.invoice_id,
    ),
  );
  const invoice = ok(
    await call("owner", "get", "/invoices/" + f.booking.invoice_id),
  );
  assert.equal(invoice.invoice.appointment_id, f.booking.id);
  assert.equal(invoice.invoice.balance_paise, 0);
  assert.ok(
    ok(await call("owner", "get", "/dashboard")).revenue >=
      Number(invoice.invoice.total_paise),
  );
});

for (const [index, actor] of ["patient", "patient2", "patient3"].entries()) {
  test(
    "Patient appointment, bill, lab order and pharmacy order " + actor,
    async () => {
      const day = dayIST(new Date(Date.now() + 86400000 * 17));
      const slot = await makeSlot(day, index * 20);
      const appointment = await book(actor, slot);
      ok(await pay(appointment.invoice_id, "accountant"), 201);
      const visit = ok(await call(actor, "get", "/patient/appointments")).find(
        (row) => row.id === appointment.id,
      );
      assert.equal(visit.status, "confirmed");
      assert.ok(visit.token_number);
      assert.equal(visit.balance_paise, 0);
      const queue = ok(await call("receptionist", "get", "/queue?date=" + day));
      assert.ok(
        queue.some(
          (row) =>
            row.appointment_id === appointment.id &&
            row.number === visit.token_number,
        ),
      );
      const lab = ok(
        await call(actor, "post", "/patient/lab-orders", {
          test_ids: [Number(f.test.id)],
          collection_mode: "clinic",
        }),
        201,
      );
      assert.ok(
        ok(await call(actor, "get", "/patient/reports")).some(
          (row) => row.id === lab.id,
        ),
      );
      assert.ok(
        ok(await call(actor, "get", "/patient/bills")).some(
          (row) => row.id === lab.invoice_id,
        ),
      );
      ok(
        await call(actor, "put", "/patient/wishlist/" + f.item.id, {
          saved: true,
        }),
      );
      assert.ok(
        ok(await call(actor, "get", "/patient/wishlist")).some(
          (row) => row.id === f.item.id,
        ),
      );
      ok(
        await call(actor, "put", "/patient/cart/" + f.item.id, { quantity: 1 }),
      );
      assert.ok(
        ok(await call(actor, "get", "/patient/cart")).some(
          (row) => row.id === f.item.id && row.quantity === 1,
        ),
      );
      const order = ok(
        await call(actor, "post", "/patient/orders", {
          delivery_mode: "pickup",
          request_key: randomUUID(),
        }),
        201,
      );
      assert.ok(
        ok(await call(actor, "get", "/patient/orders")).some(
          (row) => row.id === order.id,
        ),
      );
      const accepted = ok(
        await call(
          "pharmacy",
          "post",
          "/pharmacy/orders/" + order.id + "/action",
          {
            action: "accept",
            note: "Synthetic pickup",
          },
        ),
      );
      assert.ok(
        ok(await call(actor, "get", "/patient/bills")).some(
          (row) => row.id === accepted.invoice_id,
        ),
      );
      ok(await pay(accepted.invoice_id, "pharmacy", 2100), 201);
    },
  );
}

test("Inventory adjustment persists to the batch, ledger and public sellable count", async () => {
  const [batch] = await query(
    "SELECT id,quantity FROM inventory_batches WHERE item_id=$1",
    [f.item.id],
  );
  const adjustment = {
    batch_id: Number(batch.id),
    quantity: -1,
    reason: "Synthetic stock correction",
  };
  assert.equal(
    (
      await call("inventory", "post", "/inventory/adjust", {
        ...adjustment,
        quantity: 0,
      })
    ).status,
    400,
  );
  assert.equal(
    (await call("pharmacy", "post", "/inventory/adjust", adjustment)).status,
    403,
  );
  ok(await call("inventory", "post", "/inventory/adjust", adjustment));
  const after = ok(await call("owner", "get", "/inventory"));
  assert.equal(
    after.batches.find((row) => row.id === batch.id).quantity,
    batch.quantity - 1,
  );
  assert.ok(after.movements.some((row) => row.reason === adjustment.reason));
  const stock = ok(await call(null, "get", "/public/medicines")).find(
    (row) => row.id === f.item.id,
  );
  assert.equal(stock.sellable_stock, batch.quantity - 1);
});

test("Owner CSV exports contain synthetic records and remain owner-only", async () => {
  for (const type of [
    "patients",
    "invoices",
    "stock",
    "payments",
    "referrals",
  ]) {
    const path = "/admin/export/" + type;
    const response = await call("owner", "get", path);
    assert.equal(response.status, 200);
    assert.match(response.headers["content-type"], /text\/csv/);
    assert.ok(response.headers["content-disposition"].includes(type + ".csv"));
    assert.equal((await call("accountant", "get", path)).status, 403);
    if (type === "patients")
      assert.ok(response.text.includes("Synthetic Registry Patient Updated"));
  }
});

test("Owner marks an alert read and the event remains visible with its persisted state", async () => {
  const item = ok(await call("owner", "get", "/alerts")).find(
    (row) => !row.read_at,
  );
  assert.ok(item);
  const path = "/alerts/" + item.id + "/read";
  assert.equal((await call("patient", "post", path, {})).status, 403);
  ok(await call("owner", "post", path, {}));
  ok(await call("owner", "post", path, {}));
  assert.ok(
    ok(await call("owner", "get", "/alerts")).find((row) => row.id === item.id)
      .read_at,
  );
  assert.equal(
    (
      await query(
        "SELECT count(*) AS n FROM alert_reads WHERE alert_id=$1 AND user_id=$2",
        [item.id, actors.owner.user.id],
      )
    )[0].n,
    1,
  );
});

const tinyCatalogPng =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jXxoAAAAASUVORK5CYII=";

test("Cloudinary catalog uploads retain URL-only support and require valid configuration and files", async (t) => {
  const upload = t.mock.method(globalThis, "fetch", async () =>
    assert.fail("Provider should not be called"),
  );
  t.after(() => {
    process.env.CLOUDINARY_URL = "";
  });
  const path = "/ops/catalog/refreshments";
  const body = {
    name: "Synthetic image checks",
    price_paise: 1500,
    stock: 5,
    active: true,
  };

  process.env.CLOUDINARY_URL = "";
  assert.equal(
    (await call("owner", "post", path, { ...body, image_data: tinyCatalogPng }))
      .status,
    503,
  );
  process.env.CLOUDINARY_URL =
    "cloudinary://unused:unused@qa-cloud?upload_prefix=https://example.test";
  assert.equal(
    (await call("owner", "post", path, { ...body, image_data: tinyCatalogPng }))
      .status,
    503,
  );
  const imageUrl = "https://example.test/legacy-image.png";
  const existing = ok(
    await call("owner", "post", path, { ...body, image_url: imageUrl }),
  );
  assert.equal(existing.image_url, imageUrl);
  assert.equal(
    (
      await call("owner", "post", path, {
        ...body,
        image_data: "data:image/png;base64,SGVsbG8=",
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await call("owner", "post", path, {
        ...body,
        image_data: "data:image/png;base64," + "A".repeat(4 * 1024 * 1024 + 16),
      })
    ).status,
    413,
  );
  assert.equal(
    (
      await call("inventory", "post", path, {
        ...body,
        image_data: tinyCatalogPng,
      })
    ).status,
    403,
  );
  assert.equal(upload.mock.callCount(), 0);
});

test("Catalog images are uploaded on save and persist as optimized URLs across portals", async (t) => {
  process.env.CLOUDINARY_URL =
    "cloudinary://qa-key:qa%2Bsecret@mahaveer-local-qa?upload_prefix=https://api-eu.cloudinary.com";
  t.after(() => {
    process.env.CLOUDINARY_URL = "";
  });
  const upload = t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(
      url,
      "https://api-eu.cloudinary.com/v1_1/mahaveer-local-qa/image/upload",
    );
    assert.equal(options.method, "POST");
    assert.equal(options.redirect, "error");
    assert.equal(
      options.headers.authorization,
      "Basic " + Buffer.from("qa-key:qa+secret").toString("base64"),
    );
    assert.equal(options.body.get("overwrite"), "false");
    assert.equal(options.body.get("allowed_formats"), "png");
    assert.equal(options.body.get("file").type, "image/png");
    assert.equal(
      Buffer.from(await options.body.get("file").arrayBuffer()).toString(
        "base64",
      ),
      tinyCatalogPng.split(",")[1],
    );
    return Response.json({
      public_id: options.body.get("public_id"),
      format: "png",
      version: 1723456789,
    });
  });
  const definitions = [
    [
      "/ops/catalog/refreshments",
      "refreshments",
      { name: "Sample image item", stock: 5, price_paise: 1200, active: true },
      200,
    ],
    [
      "/admin/catalog/doctors",
      "doctors",
      {
        name: "Sample image clinician",
        qualification: "Example",
        specialization: "Example",
        experience_years: 1,
        consultation_fee_paise: 3500,
      },
      201,
    ],
    [
      "/admin/catalog/tests",
      "tests",
      {
        name: "Sample image test",
        code: "LOCAL-IMG-1",
        category: "Example",
        sample_type: "Sample",
        turnaround_hours: 1,
        price_paise: 1100,
      },
      201,
    ],
    [
      "/admin/catalog/items",
      "items",
      {
        name: "Sample image medicine",
        sku: "LOCAL-IMG-1",
        kind: "medicine",
        unit: "pack",
        prescription_required: false,
        selling_price_paise: 900,
        tax_bps: 0,
        reorder_level: 1,
      },
      201,
    ],
  ];

  for (const [path, type, data, status] of definitions) {
    const record = ok(
      await call("owner", "post", path, {
        ...data,
        image_data: tinyCatalogPng,
      }),
      status,
    );
    const url = new URL(record.image_url);
    assert.equal(url.hostname, "res.cloudinary.com");
    assert.ok(url.pathname.includes("/mahaveer-local-qa/image/upload/"));
    assert.ok(url.pathname.includes("/mahaveer/catalog/" + type + "/"));
    assert.match(url.pathname, /f_auto/);
    assert.match(url.pathname, /q_auto/);

    let records;
    if (type === "refreshments")
      records = ok(await call("receptionist", "get", "/refreshments"));
    else if (type === "items") {
      const entry = ok(await call("owner", "get", "/store-products")).find(
        (i) => i.id === record.id,
      );
      assert.equal(entry.web_published, false);
      ok(
        await call("owner", "post", "/store-products/save", {
          rows: [
            { sku: entry.sku, revision: entry.revision, web_published: true },
          ],
        }),
      );
      records = ok(await call(null, "get", "/public/medicines"));
    } else records = ok(await call(null, "get", "/public/catalog"))[type];
    assert.equal(
      records.find((row) => row.id === record.id).image_url,
      record.image_url,
    );
  }
  assert.equal(upload.mock.callCount(), 4);
  const [path, , data] = definitions[0];
  const stored = ok(await call("receptionist", "get", "/refreshments")).find(
    (row) => row.name === data.name,
  );
  upload.mock.mockImplementation(async () =>
    Response.json(
      { error: { message: "private provider error" } },
      { status: 401 },
    ),
  );
  const authorizationFailure = await call(
    "owner",
    "put",
    path + "/" + stored.id,
    { ...data, stock: 9, image_data: tinyCatalogPng },
  );
  assert.equal(authorizationFailure.status, 502);
  assert.match(authorizationFailure.body.error, /CLOUDINARY_URL/);
  assert.doesNotMatch(authorizationFailure.body.error, /private provider/);
  upload.mock.mockImplementation(async () => {
    throw new Error("provider internal error");
  });
  const failure = await call("owner", "put", path + "/" + stored.id, {
    ...data,
    stock: 9,
    image_data: tinyCatalogPng,
  });
  assert.equal(failure.status, 502);
  assert.doesNotMatch(failure.body.error, /provider internal/);
  const after = ok(await call("receptionist", "get", "/refreshments")).find(
    (row) => row.id === stored.id,
  );
  assert.equal(after.image_url, stored.image_url);
  assert.equal(after.stock, stored.stock);
});

test("A Cloudinary upload reuses a successful existing JPEG without another asset version", async (t) => {
  process.env.CLOUDINARY_URL =
    "cloudinary://qa-key:qa-secret@mahaveer-local-qa";
  t.after(() => {
    process.env.CLOUDINARY_URL = "";
  });
  const jpeg = await readFile(
    new URL("./fixtures/catalog-photo.jpg", import.meta.url),
  );
  const upload = t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(
      url,
      "https://api.cloudinary.com/v1_1/mahaveer-local-qa/image/upload",
    );
    assert.equal(options.body.get("file").type, "image/jpeg");
    assert.deepEqual(
      Buffer.from(await options.body.get("file").arrayBuffer()),
      jpeg,
    );
    assert.equal(options.body.get("allowed_formats"), "jpg");
    return Response.json({
      public_id: options.body.get("public_id"),
      format: "jpeg",
      existing: true,
    });
  });
  const product = ok(
    await call("owner", "post", "/ops/catalog/refreshments", {
      name: "Synthetic existing JPEG",
      price_paise: 2000,
      stock: 200,
      active: true,
      image_data: "data:image/jpeg;base64," + jpeg.toString("base64"),
    }),
  );
  assert.match(
    product.image_url,
    /f_auto.*q_auto.*\/mahaveer\/catalog\/refreshments\/[^/]+\.jpg$/,
  );
  assert.equal(upload.mock.callCount(), 1);
});

test("Cloudinary 401 retries with the signed upload and saves one doctor photo", async (t) => {
  process.env.CLOUDINARY_URL =
    "cloudinary://synthetic-key:synthetic-secret@mahaveer-local-qa";
  process.env.CLOUDINARY_ASSET_FOLDER = "mahaveer-catalog";
  t.after(() => {
    process.env.CLOUDINARY_URL = "";
    process.env.CLOUDINARY_ASSET_FOLDER = "";
  });
  const jpeg = await readFile(
    new URL("./fixtures/catalog-photo.jpg", import.meta.url),
  );
  let firstPublicId;
  const upload = t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(
      url,
      "https://api.cloudinary.com/v1_1/mahaveer-local-qa/image/upload",
    );
    const form = options.body;
    assert.deepEqual(Buffer.from(await form.get("file").arrayBuffer()), jpeg);
    assert.equal(form.get("overwrite"), "false");
    assert.equal(form.get("asset_folder"), "mahaveer-catalog");
    if (options.headers?.authorization) {
      firstPublicId = form.get("public_id");
      return new Response(null, {
        status: 401,
        headers: { "x-cld-error": "Authorization required" },
      });
    }
    assert.equal(form.get("public_id"), firstPublicId);
    assert.equal(form.get("api_key"), "synthetic-key");
    const timestamp = Number(form.get("timestamp"));
    assert.ok(timestamp > 0 && Math.abs(Date.now() / 1000 - timestamp) < 5);
    const material = `allowed_formats=jpg&asset_folder=mahaveer-catalog&overwrite=false&public_id=${firstPublicId}&timestamp=${timestamp}synthetic-secret`;
    assert.equal(
      form.get("signature"),
      createHash("sha1").update(material).digest("hex"),
    );
    return Response.json({
      public_id: firstPublicId,
      format: "jpg",
      version: 1723456789,
    });
  });
  const name = "Synthetic signed-retry clinician";
  const saved = ok(
    await call("owner", "post", "/admin/catalog/doctors", {
      name,
      specialization: "Example",
      qualification: "Example",
      consultation_fee_paise: 2500,
      experience_years: 1,
      image_data: "data:image/jpeg;base64," + jpeg.toString("base64"),
    }),
    201,
  );
  assert.equal(upload.mock.callCount(), 2);
  assert.ok(saved.image_url.includes(firstPublicId));
  const matches = await query("SELECT image_url FROM doctors WHERE name=$1", [
    name,
  ]);
  assert.deepEqual(matches, [{ image_url: saved.image_url }]);
});

test("Cloudinary missing Create permission identifies the asset folder and does not save a doctor", async (t) => {
  process.env.CLOUDINARY_URL =
    "cloudinary://synthetic-key9876:synthetic-secret@mahaveer-local-qa";
  process.env.CLOUDINARY_ASSET_FOLDER = "mahaveer-catalog";
  t.after(() => {
    process.env.CLOUDINARY_URL = "";
    process.env.CLOUDINARY_ASSET_FOLDER = "";
  });
  const log = t.mock.method(console, "warn", () => {});
  const upload = t.mock.method(globalThis, "fetch", async () =>
    Response.json(
      {
        error: {
          message:
            '[environment: synthetic] Request forbidden due to missing permissions (actions=["create"])',
        },
      },
      { status: 403 },
    ),
  );
  const name = "Synthetic denied clinician";
  const failure = await call("owner", "post", "/admin/catalog/doctors", {
    name,
    specialization: "Example",
    qualification: "Example",
    consultation_fee_paise: 2500,
    experience_years: 1,
    image_data: tinyCatalogPng,
  });
  assert.equal(failure.status, 502);
  assert.match(
    failure.body.error,
    /lacks Create permission in mahaveer-catalog/,
  );
  assert.equal(upload.mock.callCount(), 1);
  const [, details] = log.mock.calls.at(-1).arguments;
  assert.equal(details.reason, "missing_upload_permission");
  assert.equal(details.assetFolder, "mahaveer-catalog");
  assert.deepEqual(
    await query("SELECT id FROM doctors WHERE name=$1", [name]),
    [],
  );
});

test("A definitive Cloudinary credential rejection logs only a reason, region and key ending", async (t) => {
  process.env.CLOUDINARY_URL =
    "cloudinary://synthetic-key9876:synthetic-secret@mahaveer-local-qa";
  t.after(() => {
    process.env.CLOUDINARY_URL = "";
  });
  const log = t.mock.method(console, "warn", () => {});
  const upload = t.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response(null, {
        status: 401,
        headers: {
          "x-cld-error": "Unknown API key synthetic-key9876, synthetic-secret",
        },
      }),
  );
  const name = "Synthetic rejected image";
  const response = await call("owner", "post", "/ops/catalog/refreshments", {
    name,
    stock: 5,
    price_paise: 1200,
    active: true,
    image_data: tinyCatalogPng,
  });
  assert.equal(upload.mock.callCount(), 1);
  assert.equal(response.status, 502);
  assert.match(response.body.error, /HTTP 401/);
  assert.doesNotMatch(response.body.error, /synthetic-key|synthetic-secret/);
  const [, details] = log.mock.calls.at(-1).arguments;
  assert.equal(details.reason, "unknown_api_key");
  assert.equal(details.apiHost, "api.cloudinary.com");
  assert.equal(details.keyEnding, "9876");
  assert.doesNotMatch(
    JSON.stringify(details),
    /synthetic-key|synthetic-secret/,
  );
  assert.equal(
    (
      await query("SELECT count(*) AS n FROM refreshments WHERE name=$1", [
        name,
      ])
    )[0].n,
    0,
  );
});

test("Owner can update a staff member's page access while the current session is active", async () => {
  const uid = actors.receptionist.user.id;
  const access = {
    patients: "write",
    appointments: "read",
    requests: "hidden",
  };
  try {
    assert.equal(
      (
        await call("owner", "patch", "/admin/users/" + uid, {
          page_access: { reports: "read" },
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await call("receptionist", "patch", "/admin/users/" + uid, {
          page_access: access,
        })
      ).status,
      403,
    );
    ok(
      await call("owner", "patch", "/admin/users/" + uid, {
        page_access: access,
      }),
    );
    assert.deepEqual(
      ok(await call("receptionist", "get", "/auth/me")).user.page_access,
      access,
    );
    assert.deepEqual(
      (await query("SELECT page_access FROM users WHERE id=$1", [uid]))[0]
        .page_access,
      access,
    );
    assert.equal((await call("receptionist", "get", "/requests")).status, 403);
    assert.equal((await call("receptionist", "get", "/patients")).status, 403);
    assert.equal(
      (await call("receptionist", "get", "/appointments")).status,
      200,
    );
    assert.equal(
      (await call("receptionist", "post", "/appointments", {})).status,
      403,
    );
    const record = ok(
      await call("receptionist", "post", "/patients", {
        name: "Synthetic Write Only",
        phone: "910000000089",
        date_of_birth: "1990-02-15",
        gender: "unspecified",
        consent: true,
      }),
      201,
    );
    assert.equal(
      (await call("receptionist", "get", "/patients/" + record.id)).status,
      403,
    );
    assert.equal(
      ok(await call("owner", "get", "/patients?q=" + record.patient_no)).rows[0]
        .id,
      record.id,
    );
    ok(
      await call("owner", "patch", "/admin/users/" + uid, {
        page_access: { patients: "read_write" },
      }),
    );
    assert.equal(
      (await call("receptionist", "get", "/patients?q=" + record.patient_no))
        .status,
      200,
    );
  } finally {
    ok(
      await call("owner", "patch", "/admin/users/" + uid, { page_access: {} }),
    );
  }
});

test("Refreshments, new laboratory tests and new medicines require a photo", async () => {
  const product = {
    name: "Synthetic snack",
    price_paise: 1500,
    stock: 5,
    active: true,
  };
  assert.equal(
    (await call("owner", "post", "/ops/catalog/refreshments", product)).status,
    400,
  );
  const test = {
    name: "Photo-required test",
    code: "QA-PHOTO-TEST",
    category: "Sample",
    sample_type: "Sample",
    turnaround_hours: 1,
    price_paise: 1000,
  };
  assert.equal(
    (await call("owner", "post", "/admin/catalog/tests", test)).status,
    400,
  );
  const item = {
    name: "Photo-required medicine",
    sku: "QA-PHOTO-MED",
    kind: "medicine",
    unit: "pack",
    prescription_required: false,
    selling_price_paise: 900,
    tax_bps: 0,
    reorder_level: 1,
  };
  assert.equal(
    (await call("owner", "post", "/admin/catalog/items", item)).status,
    400,
  );
  const created = ok(
    await call("owner", "post", "/ops/catalog/refreshments", {
      ...product,
      image_url: catalogPhoto,
    }),
  );
  assert.equal(
    ok(
      await call(
        "owner",
        "put",
        "/ops/catalog/refreshments/" + created.id,
        product,
      ),
    ).image_url,
    catalogPhoto,
  );
  assert.equal(
    (
      await call("owner", "put", "/ops/catalog/refreshments/" + created.id, {
        ...product,
        image_url: "",
      })
    ).status,
    400,
  );
});

// Commerce release. These run against the same in-memory database, with external providers disabled.
test("Purchase permissions, discounted GST totals, free packs, duplicate invoice and rollback", async () => {
  const dealer = {
    name: "Ridge Supplies",
    owner_name: "Sample owner",
    credit_days: 20,
    gstin: "DEMO-GST",
    address: "Local QA address",
  };
  assert.equal(
    (await call("receptionist", "post", "/purchases/catalog/suppliers", dealer))
      .status,
    403,
  );
  const created = ok(
    await call("pharmacy", "post", "/purchases/catalog/suppliers", dealer),
    201,
  );
  assert.equal(created.owner_name, dealer.owner_name);
  const l = {
    sku: "COM-101",
    name: "Demo product",
    barcode: "001900",
    hsn_code: "DEMO",
    pack: "box",
    manufacturer: "Demo manufacturer",
    batch_no: "Z-1",
    expires_on: f.nextDay,
    quantity: 10,
    free_quantity: 2,
    cost_price_paise: 6000,
    selling_price_paise: 10000,
    discount_bps: 1000,
    gst_bps: 500,
    mrp_paise: 12000,
    image_url: catalogPhoto,
    prescription_required: false,
  };
  const request = {
    supplier_id: created.id,
    bill_number: "RP-001",
    document_id: f.document.id,
    bill_date: today(),
    due_date: f.nextDay,
    lines: [l],
    expected_total_paise: 56700,
  };
  const save = (b) => call("pharmacy", "post", "/purchases", b);
  assert.equal(
    (await save({ ...request, expected_total_paise: 12 })).status,
    409,
  );
  assert.equal(
    (
      await save({
        ...request,
        lines: [l, { ...l, sku: "COM-102", barcode: "001901", mrp_paise: 30 }],
        expected_total_paise: 113400,
      })
    ).status,
    400,
  );
  assert.equal(
    (await query("SELECT * FROM inventory_items WHERE sku LIKE 'COM-%'"))
      .length,
    0,
  );
  const bill = ok(await save(request), 201);
  assert.equal((await save({ ...request, bill_number: "rp-001" })).status, 409);
  const [prod] = await query(
    "SELECT * FROM inventory_summary WHERE sku='COM-101'",
  );
  assert.equal(prod.sellable_stock, 12);
  const listing = ok(await call("pharmacy", "get", "/store-products")).find(
    (i) => i.id === prod.id,
  );
  assert.equal(listing.web_published, false);
  ok(
    await call("pharmacy", "post", "/store-products/save", {
      rows: [
        { sku: prod.sku, revision: listing.revision, web_published: true },
      ],
    }),
  );
  assert.equal(prod.next_tax, 500);
  assert.equal(prod.barcode, "001900");
  const payment = {
    amount_paise: 26700,
    method: "bank",
    reference: "TEST-RP-1",
    idempotency_key: randomUUID(),
  };
  for (let i = 0; i < 2; i++)
    ok(
      await call(
        "pharmacy",
        "post",
        "/purchases/" + bill.id + "/payments",
        payment,
      ),
      201,
    );
  const [history] = ok(
    await call("pharmacy", "get", "/purchases?dealer=" + created.id),
  );
  assert.equal(history.balance_paise, 30000);
  assert.equal(history.lines[0].gst_paise, 2700);
  assert.equal(history.lines[0].discount_paise, 6000);
  assert.equal(history.payments.length, 1);
  f.receipt = { prod, created, l, request };
});
test("Same batch from two dealers keeps separate stock lots, rates, HSN and sale history", async () => {
  const { prod, created, l, request } = f.receipt;
  ok(
    await call("inventory", "post", "/purchases", {
      ...request,
      supplier_id: f.supplier.id,
      lines: [{ ...l, item_id: prod.id, selling_price_paise: 11000 }],
    }),
    201,
  );
  const saleData = {
    patient_id: f.patient.id,
    request_key: randomUUID(),
    items: [{ item_id: prod.id, quantity: 13 }],
  };
  const sale = ok(
    await call("pharmacy", "post", "/pharmacy/sales", saleData),
    201,
  );
  assert.equal(
    (await call("pharmacy", "post", "/pharmacy/sales", saleData)).status,
    409,
  );
  assert.equal(sale.total_paise, 137550);
  ok(await pay(sale.id, "pharmacy", sale.total_paise), 201);
  const sales = ok(await call("pharmacy", "get", "/commerce/sales/pharmacy"));
  const row = sales.find((r) => r.id === sale.id);
  assert.equal(row.patient_name, f.patient.name);
  assert.equal(row.lines[0].dealer, created.name);
  assert.equal(row.lines[1].dealer, f.supplier.name);
  assert.equal(row.lines[0].hsn_code, l.hsn_code);
  assert.equal(row.balance_paise, 0);
  const pub = ok(await call(null, "get", "/public/medicines")).find(
    (m) => m.id === prod.id,
  );
  assert.equal(pub.selling_price_paise, 11000);
  assert.equal(pub.sellable_stock, 11);
  assert.equal(pub.cost_price_paise, undefined);
  assert.equal(
    (await call("lab", "get", "/commerce/sales/pharmacy")).status,
    403,
  );
  assert.equal(
    (await call("patient", "get", "/commerce/sales/pharmacy")).status,
    403,
  );
});
test("Prescription-only submission keeps the cart separate, requires verification and supports a staff fill", async () => {
  const { prod } = f.receipt;
  const path = "/patient/cart/" + prod.id;
  ok(await call("patient", "put", path, { quantity: 1 }));
  const doc = ok(
    await call("patient", "post", "/documents", {
      purpose: "prescription",
      filename: "demo.pdf",
      data: Buffer.from("%PDF-1.4\nTest").toString("base64"),
    }),
    201,
  );
  const payload = {
    prescription_only: true,
    prescription_document_id: doc.id,
    delivery_mode: "pickup",
    request_key: randomUUID(),
  };
  assert.equal(
    (await call("patient2", "post", "/patient/orders", payload)).status,
    403,
  );
  const order = ok(
    await call("patient", "post", "/patient/orders", payload),
    201,
  );
  assert.equal(
    ok(await call("patient", "get", "/patient/cart")).find(
      (i) => i.id === prod.id,
    ).quantity,
    1,
  );
  const action = {
    note: "Local test verification",
    action: "accept",
    fill: [{ item_id: prod.id, quantity: 1 }],
  };
  const accept = (b) =>
    call("pharmacy", "post", "/pharmacy/orders/" + order.id + "/action", b);
  assert.equal((await accept(action)).status, 400);
  const accepted = ok(await accept({ ...action, prescription_verified: true }));
  assert.equal(accepted.status, "accepted");
  const entry = ok(await call("patient", "get", "/patient/orders")).find(
    (x) => x.id === order.id,
  );
  assert.equal(entry.events[0].status, "accepted");
  assert.equal(entry.events[0].by, undefined);
  assert.equal(
    (await accept({ ...action, prescription_verified: true })).status,
    409,
  );
});
test("Packages charge once, reject duplicate components, and create reviewable result rows", async () => {
  const base = {
    category: "Testing",
    sample_type: "Synthetic",
    price_paise: 10001,
    turnaround_hours: 4,
    image_url: catalogPhoto,
    home_collection: true,
  };
  const create = (b) =>
    call("owner", "post", "/admin/catalog/tests", { ...base, ...b });
  const one = ok(await create({ name: "Component one", code: "CPT1" }), 201),
    two = ok(await create({ name: "Component two", code: "CPT2" }), 201);
  const pkg = ok(
    await create({
      name: "Example checkup",
      code: "CPKG",
      component_ids: [one.id, two.id],
      list_price_paise: 18000,
      audience: "Adults",
    }),
    201,
  );
  const book = (ids) =>
    call("patient", "post", "/patient/lab-orders", {
      test_ids: ids,
      collection_mode: "clinic",
    });
  assert.equal((await book([pkg.id, one.id])).status, 400);
  const order = ok(await book([pkg.id]), 201);
  const parts = await query("SELECT * FROM lab_order_items WHERE order_id=$1", [
    order.id,
  ]);
  assert.equal(parts.length, 2);
  assert.equal(parts[0].price_paise + parts[1].price_paise, 10001);
  assert.equal(parts[0].package_name, pkg.name);
  const bill = ok(await call("lab", "get", "/invoices/" + order.invoice_id));
  assert.equal(bill.items.length, 1);
  assert.equal(bill.invoice.total_paise, 10001);
  assert.ok(
    ok(await call("lab_manager", "get", "/commerce/sales/lab")).some(
      (i) => i.id === order.invoice_id,
    ),
  );
});
test("Refreshment receipts require owner access and cannot duplicate stock on retry", async () => {
  const product = ok(
    await call("owner", "post", "/ops/catalog/refreshments", {
      name: "Sample drink",
      barcode: "R-101",
      category: "Water",
      price_paise: 2000,
      stock: 3,
      active: true,
      image_url: catalogPhoto,
    }),
  );
  const receipt = {
    refreshment_id: product.id,
    received: 7,
    cost_paise: 1300,
    reference: "D-101",
    request_key: randomUUID(),
  };
  const create = (role) =>
    call(role, "post", "/refreshments/receipts", receipt);
  assert.equal((await create("receptionist")).status, 403);
  ok(await create("owner"), 201);
  assert.equal((await create("owner")).status, 409);
  assert.equal(
    (await query("SELECT stock FROM refreshments WHERE id=$1", [product.id]))[0]
      .stock,
    10,
  );
  assert.equal(
    ok(await call("owner", "get", "/refreshments/receipts"))[0].received,
    7,
  );
});

test("Pharmacy print data retains the original seller and batch after a settings edit", async () => {
  const original = ok(await call("owner", "get", "/admin/settings"));
  const patch = async (name) =>
    ok(
      await call("owner", "patch", "/admin/settings", {
        ...original,
        pharmacy_name: name,
        pharmacy_gstin: "LOCAL-DEMO",
        pharmacy_licence: "EXAMPLE",
      }),
    );
  await patch("Local seller A");
  const sale = ok(
    await call("pharmacy", "post", "/pharmacy/sales", {
      patient_id: f.patient.id,
      items: [{ item_id: f.receipt.prod.id, quantity: 1 }],
    }),
    201,
  );
  await patch("Local seller B");
  const bill = ok(await call("patient", "get", "/patient/bills/" + sale.id));
  assert.equal(bill.invoice.seller.name, "Local seller A");
  assert.equal(bill.items[0].expires_on, f.nextDay);
  assert.equal(bill.items[0].hsn_code, "DEMO");
  assert.equal(
    ok(await call("pharmacy", "get", "/invoices/" + sale.id)).invoice.seller
      .name,
    "Local seller A",
  );
});

const inventoryPath = "/lab-inventory";
const labValues = {
  name: "Inventory panel",
  code: "LC-091",
  sample_type: "Serum",
  category: "Chemistry",
  turnaround_hours: 8,
  price_paise: 36000,
  list_price_paise: 41500,
  image_url: catalogPhoto,
  home_collection: true,
};
const listLab = async (role = "lab_manager") =>
  ok(await call(role, "get", inventoryPath));
const loadTest = async (id) => (await listLab()).find((t) => t.id === id);
test("Laboratory access is restricted to the lab team and owner, respecting Laboratory permissions", async () => {
  for (const role of [
    null,
    "receptionist",
    "patient",
    "doctor",
    "physio",
    "pharmacy",
    "accountant",
  ]) {
    assert.equal(
      (await call(role, "get", inventoryPath)).status,
      role ? 403 : 401,
    );
    assert.equal(
      (await call(role, "post", inventoryPath, labValues)).status,
      role ? 403 : 401,
    );
  }
  const who = actors.lab.user.id;
  const [prior] = await query("SELECT page_access FROM users WHERE id=$1", [
    who,
  ]);
  try {
    await query("UPDATE users SET page_access=$1 WHERE id=$2", [
      JSON.stringify({ lab: "read" }),
      who,
    ]);
    await listLab("lab");
    assert.equal(
      (await call("lab", "post", inventoryPath, labValues)).status,
      403,
    );
    assert.equal(
      (
        await call("lab", "delete", inventoryPath + "/1", {
          revision: "0".repeat(32),
        })
      ).status,
      403,
    );
    await query("UPDATE users SET page_access=$1 WHERE id=$2", [
      JSON.stringify({ lab: "hidden" }),
      who,
    ]);
    assert.equal((await call("lab", "get", inventoryPath)).status, 403);
  } finally {
    await query("UPDATE users SET page_access=$1 WHERE id=$2", [
      JSON.stringify(prior.page_access),
      who,
    ]);
  }
});
test("Staff and owner manage the same listings, check stale edits, record activity and protect active packages", async () => {
  const add = async (v) =>
    ok(
      await call("lab_manager", "post", inventoryPath, { ...labValues, ...v }),
      201,
    );
  const a = await add({}),
    b = await add({ code: "LC-092", name: "Inventory marker" });
  const record = await loadTest(a.id),
    path = inventoryPath + "/" + a.id;
  const check = async (live) => {
    for (const who of [null, "patient"]) {
      const list = ok(await call(who, "get", "/public/catalog")).tests;
      assert.equal(
        list.some((t) => t.id === a.id),
        live,
      );
      assert(
        list.every(
          (t) =>
            !(
              "used_in_orders" in t ||
              "revision" in t ||
              "reference_note" in t
            ),
        ),
      );
    }
  };
  await check(true);
  assert.equal(
    (
      await call("owner", "post", inventoryPath, {
        ...labValues,
        code: "lc-091",
      })
    ).status,
    409,
  );
  assert.equal(
    (
      await call("lab_manager", "post", inventoryPath, {
        ...labValues,
        image_url: "",
        code: "LC-099",
      })
    ).status,
    400,
  );
  assert.equal(
    (await call("lab", "put", path, { ...record, list_price_paise: 1 })).status,
    400,
  );
  const changed = ok(
    await call("lab", "put", path, { ...record, price_paise: 36500 }),
  );
  assert.equal(changed.price_paise, 36500);
  assert.equal((await call("owner", "put", path, record)).status, 409);
  const toggle = async (testId, active, status = 200) =>
    ok(
      await call("owner", "patch", inventoryPath + "/" + testId, {
        active,
        revision: (await loadTest(testId)).revision,
      }),
      status,
    );
  await toggle(a.id, false);
  await check(false);
  await toggle(a.id, true);
  await check(true);
  const pack = await add({
    code: "LC-093",
    name: "Inventory pair",
    component_ids: [a.id, b.id],
  });
  await toggle(a.id, false, 409);
  assert.equal(
    (
      await call("lab", "delete", path, {
        revision: (await loadTest(a.id)).revision,
      })
    ).status,
    409,
  );
  await toggle(pack.id, false);
  await toggle(a.id, false);
  await toggle(pack.id, true, 400);
  await toggle(a.id, true);
  const remove = async (testId) =>
    ok(
      await call("lab_manager", "delete", inventoryPath + "/" + testId, {
        revision: (await loadTest(testId)).revision,
      }),
    );
  await remove(pack.id);
  await remove(a.id);
  await remove(b.id);
  await check(false);
  const log = ok(await call("owner", "get", path + "/history"));
  assert(
    log.some((r) => r.action === "delete") &&
      log.some((r) => r.action === "update") &&
      log.some((r) => r.action === "pause"),
  );
});
test("Lab listings with orders, linked partners or historical package items are retained", async () => {
  const stockItem = async (code, name, component_ids = []) =>
    ok(
      await call("lab_manager", "post", inventoryPath, {
        ...labValues,
        code,
        name,
        component_ids,
      }),
      201,
    );
  const testA = await stockItem("LP-010", "Primary indicator");
  const testB = await stockItem("LP-011", "Secondary indicator");
  const pack = await stockItem("LP-012", "Two indicators", [
    testA.id,
    testB.id,
  ]);
  ok(
    await call("patient", "post", "/patient/lab-orders", {
      test_ids: [pack.id],
      collection_mode: "clinic",
    }),
    201,
  );
  const history = await loadTest(pack.id);
  assert(history.used_in_orders);
  assert.equal(
    (
      await call("lab_manager", "delete", inventoryPath + "/" + pack.id, {
        revision: history.revision,
      })
    ).status,
    409,
  );
  const row = await loadTest(testA.id);
  assert(row.used_in_orders);
  const path = inventoryPath + "/" + row.id;
  assert.equal(
    (await call("owner", "delete", path, { revision: row.revision })).status,
    409,
  );
  assert.equal(
    (await call("owner", "put", path, { ...row, name: row.name + " extra" }))
      .status,
    409,
  );
  const c = ok(
    await call("owner", "post", inventoryPath, {
      ...labValues,
      code: "LC-094",
    }),
    201,
  );
  const [partner] = await query(
    "INSERT INTO lab_partners(name,phone) VALUES('Pathology department','910000000077') RETURNING id",
  );
  await query(
    "INSERT INTO lab_partner_prices(partner_id,test_id,price_paise) VALUES($1,$2,100)",
    [partner.id, c.id],
  );
  const linked = await loadTest(c.id);
  assert(linked.has_rates);
  assert.equal(
    (
      await call("lab_manager", "delete", inventoryPath + "/" + c.id, {
        revision: linked.revision,
      })
    ).status,
    409,
  );
});

test("An incomplete checkup is flagged in inventory and hidden from the patient website", async () => {
  const t = ok(
    await call("owner", "post", inventoryPath, {
      ...labValues,
      name: "Two indices",
      code: "LP-013",
    }),
    201,
  );
  // Simulate a legacy import with two missing components.
  await query(
    "UPDATE lab_tests SET component_ids=ARRAY[-1,-2]::bigint[] WHERE id=$1",
    [t.id],
  );
  assert.equal((await loadTest(t.id)).parts_ready, false);
  for (const who of [null, "patient"]) {
    const rows = ok(await call(who, "get", "/public/catalog")).tests;
    assert(!rows.some((v) => v.id === t.id));
  }
});

const listStore = async () =>
  ok(await call("pharmacy", "get", "/store-products"));
const saveStore = (...rows) =>
  call("pharmacy", "post", "/store-products/save", { rows });
const checkPublic = async (who = null) =>
  ok(await call(who, "get", "/public/medicines"));
const storeRow = (sku) => ({
  sku,
  name: "Wellness " + sku,
  pack: "Pack",
  image_url: catalogPhoto,
  prescription_required: false,
  web_published: true,
});
async function storeWithBatch(sku) {
  const [entry] = ok(await saveStore(storeRow(sku))).products;
  await query(
    "UPDATE inventory_items SET selling_price_paise=1500 WHERE id=$1",
    [entry.id],
  );
  const [lot] = await query(
    "INSERT INTO inventory_batches(item_id,batch_no,expires_on,quantity,cost_price_paise,selling_price_paise) VALUES($1,'A',CURRENT_DATE+30,9,1000,1500) RETURNING *",
    [entry.id],
  );
  return lot;
}
const stock = async (id) =>
  (await query("SELECT * FROM pharmacy_availability WHERE id=$1", [id]))[0];
const checkout = async (item_id, quantity) => {
  ok(await call("patient3", "put", "/patient/cart/" + item_id, { quantity }));
  return ok(
    await call("patient3", "post", "/patient/orders", {
      delivery_mode: "pickup",
      request_key: randomUUID(),
    }),
    201,
  );
};
const counter = (item_id, quantity) =>
  call("pharmacy", "post", "/pharmacy/sales", {
    patient_id: f.patient.id,
    request_key: randomUUID(),
    items: [{ item_id, quantity }],
  });
const action = (order, action) =>
  call("pharmacy", "post", "/pharmacy/orders/" + order.id + "/action", {
    action,
    note: "Availability confirmed",
  });
test("Publishing is role restricted, atomic and cannot change quantity, Rx or a newer edit", async () => {
  assert.equal((await call("patient", "get", "/store-products")).status, 403);
  assert.equal(
    (
      await call("lab", "post", "/store-products/save", {
        rows: [storeRow("W1")],
      })
    ).status,
    403,
  );
  assert.equal((await saveStore(storeRow("W1"), storeRow("w1"))).status, 400);
  assert.equal(
    (
      await saveStore(storeRow("W1"), {
        ...storeRow("W2"),
        image_url: undefined,
      })
    ).status,
    400,
  );
  assert.equal(
    (await saveStore({ ...storeRow("W1"), quantity: 100 })).status,
    400,
  );
  assert.equal(
    (await listStore()).some((p) => p.sku === "W1"),
    false,
  );
  ok(await saveStore(storeRow("W1"), storeRow("W2")));
  const w = (await listStore()).find((p) => p.sku === "W1");
  assert.equal(w.available_stock, 0);
  assert.equal(
    (await checkPublic()).some((i) => i.sku === "W1"),
    false,
  );
  const patch = {
    sku: w.sku,
    revision: w.revision,
    web_published: true,
    health_group: "Heart care",
  };
  assert.equal(
    (await saveStore({ ...patch, prescription_required: true })).status,
    409,
  );
  ok(await saveStore(patch));
  assert.equal((await saveStore(patch)).status, 409);
});
test("Receipt without photo stays hidden until published, then signed in and guest catalogs agree", async () => {
  const line = {
    ...f.receipt.l,
    sku: "SPR-009",
    name: "Vera Gel",
    barcode: "009713",
    image_url: undefined,
  };
  ok(
    await call("inventory", "post", "/purchases", {
      ...f.receipt.request,
      bill_number: "SUP-009",
      lines: [line],
    }),
    201,
  );
  const i = (await listStore()).find((i) => i.sku === line.sku);
  assert.equal(i.available_stock, 12);
  assert.equal(i.web_published, false);
  assert.equal(
    (await checkPublic()).some((v) => v.id === i.id),
    false,
  );
  const edit = { sku: i.sku, revision: i.revision, web_published: true };
  assert.equal((await saveStore(edit)).status, 400);
  ok(
    await saveStore({
      ...edit,
      image_url: catalogPhoto,
      health_group: "Skin care",
    }),
  );
  const published = (await checkPublic()).find((v) => v.id === i.id);
  assert.equal(published.health_group, "Skin care");
  assert.equal(published.sellable_stock, 12);
  assert.deepEqual(
    published,
    (await checkPublic("patient")).find((v) => v.id === i.id),
  );
  ok(
    await saveStore({
      sku: i.sku,
      revision: (await stock(i.id)).revision,
      web_published: false,
    }),
  );
  assert.equal(
    (await checkPublic()).some((v) => v.id === i.id),
    false,
  );
  assert.equal((await stock(i.id)).total_stock, 12);
});
test("Holds protect counter sales and corrections and release on patient cancellation, rejection or timeout", async () => {
  const { id, item_id } = await storeWithBatch("HOLD-009");
  const order = await checkout(item_id, 7);
  assert.equal((await stock(item_id)).available_stock, 2);
  assert.equal((await counter(item_id, 3)).status, 409);
  const adjust = (expected_quantity, quantity) =>
    call("pharmacy", "post", "/inventory/adjust", {
      batch_id: id,
      expected_quantity,
      quantity,
      reason: "Counted on shelf",
    });
  assert.equal((await adjust(9, -3)).status, 409);
  const cancel = "/patient/orders/" + order.id + "/cancel";
  assert.equal((await call("patient2", "post", cancel, {})).status, 404);
  ok(await call("patient3", "post", cancel, {}));
  ok(await call("patient3", "post", cancel, {}));
  assert.equal((await stock(item_id)).available_stock, 9);
  ok(await action(await checkout(item_id, 5), "reject"));
  assert.equal((await stock(item_id)).reserved_stock, 0);
  const expired = await checkout(item_id, 6);
  await query(
    "UPDATE pharmacy_order_items SET reserved_until=now()-interval '1 minute' WHERE order_id=$1",
    [expired.id],
  );
  assert.equal((await stock(item_id)).available_stock, 9);
  ok(await adjust(9, -4));
  assert.equal((await adjust(9, -1)).status, 409);
  assert.equal((await action(expired, "accept")).status, 409);
  assert.equal((await stock(item_id)).total_stock, 5);
});
test("Accept deducts once in expiry order, skips expired lots and records batch history", async () => {
  const { item_id } = await storeWithBatch("FEFO-009");
  await query(
    "INSERT INTO inventory_batches(item_id,batch_no,expires_on,quantity,cost_price_paise,selling_price_paise) VALUES($1,'B',CURRENT_DATE+1,3,900,1400),($1,'C',CURRENT_DATE-1,100,800,1300)",
    [item_id],
  );
  const order = await checkout(item_id, 7);
  assert.equal((await stock(item_id)).available_stock, 5);
  const accepted = ok(await action(order, "accept"));
  assert.equal((await action(order, "accept")).status, 409);
  assert.equal(
    (
      await call(
        "patient3",
        "post",
        "/patient/orders/" + order.id + "/cancel",
        {},
      )
    ).status,
    409,
  );
  assert.equal((await stock(item_id)).reserved_stock, 0);
  const lots = await query(
    "SELECT quantity FROM inventory_batches WHERE item_id=$1 ORDER BY batch_no",
    [item_id],
  );
  assert.deepEqual(
    lots.map((b) => b.quantity),
    [5, 0, 100],
  );
  const movements = await query(
    "SELECT quantity FROM stock_movements WHERE invoice_id=$1",
    [accepted.invoice_id],
  );
  assert.equal(
    movements.reduce((n, m) => n + m.quantity, 0),
    -7,
  );
  ok(await counter(item_id, 5), 201);
  assert.equal((await counter(item_id, 1)).status, 409);
  assert.equal((await stock(item_id)).available_stock, 0);
});

test("Movement history finds older changes by SKU, respects cursor, and is private", async () => {
  const path = "/inventory?ledger=1&term=FEFO-009";
  const h = ok(await call("inventory", "get", path));
  assert.equal(h.rows.length, 3);
  const older = ok(
    await call("pharmacy", "get", path + "&before=" + h.rows[0].id),
  );
  assert.equal(older.rows.length, 2);
  assert.ok(
    older.rows.every((r) => r.id < h.rows[0].id && r.sku === "FEFO-009"),
  );
  assert.equal((await call("patient", "get", path)).status, 403);
});

test("purchase history keeps a bill without item rows and returns stable arrays", async () => {
  const [dealer] = await query(
    "INSERT INTO suppliers(name) VALUES('Ledger regression supplier') RETURNING id",
  );
  const [bill] = await query(
    "INSERT INTO purchase_bills(supplier_id,bill_number,bill_date,due_date,document_id,total_paise,created_by) VALUES($1,'NO-LINES',CURRENT_DATE,CURRENT_DATE,$2,12345,$3) RETURNING id",
    [dealer.id, f.document.id, actors.pharmacy.user.id],
  );
  const path = "/purchases?dealer=" + dealer.id;
  const [unpaid] = ok(await call("owner", "get", path));
  assert.deepEqual(unpaid.lines, []);
  assert.deepEqual(unpaid.payments, []);
  assert.equal(Number(unpaid.balance_paise), 12345);

  await query(
    "INSERT INTO supplier_payments(purchase_bill_id,amount_paise,method,reference,idempotency_key,created_by) VALUES($1,2000,'cash','ref',$2,$3)",
    [bill.id, randomUUID(), actors.pharmacy.user.id],
  );
  for (const role of ["owner", "pharmacy"]) {
    const [updated] = ok(await call(role, "get", path));
    assert.equal(updated.id, bill.id);
    assert.deepEqual(updated.lines, []);
    assert.equal(updated.payments.length, 1);
    assert.equal(Number(updated.balance_paise), 10345);
  }
});
