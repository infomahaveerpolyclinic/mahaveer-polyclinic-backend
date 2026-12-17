import { pharmacyStore } from "./pharmacy-store.js";
import { dayIST } from "./events.js";
import {
  labInventory,
  writeLabTest,
  labPrivateSql,
  labPartsReadySql,
} from "./lab-inventory.js";
import { commerce } from "./commerce.js";
import {
  staffPageAccess,
  pageAccessSchema,
  validatePageAccess,
  canUsePage,
  hasPageOverrides,
} from "./staff-page-access.js";
import { applyCatalogImage } from "./catalog-images.js";
import { qaFixturePattern } from "./qa-catalog.js";
import {
  bookVisit,
  settleInvoice,
  syncAppointmentToken,
  voidUnpaidVisit,
} from "./clinic.js";
import { advanced } from "./routes.js";
import { webhooks } from "./webhooks.js";
import { apiLimit } from "./limits.js";
import express from "express";
import cors from "cors";
import helmet from "helmet";
import cookieParser from "cookie-parser";
import rateLimit from "express-rate-limit";
import { query, transaction } from "./db.js";
import {
  asyncRoute as A,
  roles,
  operations,
  fail,
  authenticate,
  hash,
  token,
  csrfFor,
  hashPassword,
  verifyPassword,
  cookieOptions,
  audit,
  doctorId,
  canAccessPatient,
} from "./security.js";
import {
  z,
  id,
  text,
  note,
  money,
  phone,
  date,
  dob,
  patientSchema,
  appointmentSchema,
  parse,
} from "./validation.js";
import { createInvoice, dispense } from "./billing.js";
import { whatsappReady } from "./whatsapp.js";
function whatsappConfigHasOtpTemplate() {
  try {
    const templates = JSON.parse(process.env.WHATSAPP_TEMPLATES_JSON || "{}");
    return whatsappReady() && Boolean(templates.auth_otp?.name);
  } catch {
    return false;
  }
}
export const app = express();
app.disable("x-powered-by");
if (process.env.TRUST_PROXY === "true") app.set("trust proxy", 1);
const origins = (
  process.env.APP_ORIGINS ||
  "http://localhost:5173,http://localhost:5174,http://localhost:5175"
)
  .split(",")
  .map((s) => s.trim());
if (process.env.NODE_ENV === "production") {
  if (
    !process.env.APP_ORIGINS ||
    origins.some((o) => !/^https:\/\/[^/]+$/.test(o))
  )
    throw new Error(
      "APP_ORIGINS must contain exact HTTPS origins in production",
    );
  if (!process.env.PATIENT_URL || !origins.includes(process.env.PATIENT_URL))
    throw new Error("PATIENT_URL must match a configured HTTPS origin");
}
app.use(helmet());
app.use(
  cors({
    origin: (origin, cb) => cb(null, !origin || origins.includes(origin)),
    credentials: true,
  }),
);
app.use("/api/webhooks", webhooks);
app.use(express.json({ limit: "8mb" }));
app.use("/api", apiLimit);
app.use("/api", (req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});
app.use(cookieParser());
app.use("/api", (req, res, next) => {
  if (
    !["GET", "HEAD", "OPTIONS"].includes(req.method) &&
    !origins.includes(req.headers.origin)
  )
    return res.status(403).json({ error: "Untrusted request origin." });
  next();
});
app.get("/", (req, res) =>
  res.json({ service: "Mahaveer Poly Clinic API", health: "/api/health" }),
);
app.get(
  "/api/health",
  A(async (req, res) => {
    await query("SELECT 1");
    res.json({ status: "ok", service: "Mahaveer Poly Clinic API" });
  }),
);
app.get(
  "/api/cron/maintenance",
  A(async (req, res) => {
    const configured = process.env.CRON_SECRET || "";
    const supplied = req.get("authorization") || "";
    const { timingSafeEqual } = await import("node:crypto");
    const expected = Buffer.from(`Bearer ${configured}`);
    const actual = Buffer.from(supplied);
    if (
      configured.length < 32 ||
      expected.length !== actual.length ||
      !timingSafeEqual(expected, actual)
    )
      return res.status(401).json({ error: "Unauthorized." });
    const { maintenance, deliverNotifications } = await import("./jobs.js");
    await maintenance();
    await deliverNotifications();
    res.json({ ok: true });
  }),
);
const authLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "Too many attempts. Please try again later." },
});
const publicLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 40,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "Too many requests. Please try again later." },
});
// A public GET has the same catalog for every session, including old QA accounts.
app.use(
  "/api",
  (req, res, next) => {
    if (
      ["GET", "HEAD"].includes(req.method) &&
      /^\/public\/(catalog|medicines|slots|collection-slots)\/?$/i.test(
        req.path,
      )
    )
      return next();
    return authenticate(req, res, next);
  },
  staffPageAccess,
);
app.use("/api", commerce);
app.use("/api", advanced);
const R = express.Router();
app.use("/api", R);
R.post(
  "/auth/login",
  authLimit,
  A(async (req, res) => {
    const v = parse(
      z.object({
        email: z
          .string()
          .email()
          .transform((s) => s.toLowerCase()),
        password: z.string().min(1).max(200),
      }),
      req,
    );
    const [u] = await query(
      "SELECT * FROM users WHERE email=$1 AND active=true",
      [v.email],
    );
    // Run a scrypt calculation on unknown accounts as well.
    if (!u) {
      hashPassword(v.password);
      fail(401, "Email or password is incorrect.");
    }
    if (!verifyPassword(v.password, u.password_hash))
      fail(401, "Email or password is incorrect.");
    const t = token();
    await transaction(async (db) => {
      await db.query("DELETE FROM sessions WHERE expires_at<=now()");
      await db.query(
        "INSERT INTO sessions(token_hash,user_id,expires_at) VALUES($1,$2,now()+interval '8 hours')",
        [hash(t), u.id],
      );
      await audit(db, u, "login", "session");
    });
    res.cookie("mpc_session", t, cookieOptions()).json({
      user: {
        id: u.id,
        name: u.name,
        email: u.email,
        role: u.role,
        must_change_password: u.must_change_password,
        last_login_at: u.last_login_at,
        page_access: u.page_access,
      },
      csrfToken: csrfFor(t),
    });
  }),
);
R.get(
  "/auth/me",
  roles(...operations),
  A(async (req, res) => res.json({ user: req.user, csrfToken: req.csrf })),
);
R.post(
  "/auth/logout",
  roles(...operations),
  A(async (req, res) => {
    await query("DELETE FROM sessions WHERE token_hash=$1", [
      hash(req.cookies.mpc_session),
    ]);
    res
      .clearCookie("mpc_session", cookieOptions({ clearing: true }))
      .json({ ok: true });
  }),
);
R.post(
  "/auth/password",
  roles(...operations),
  A(async (req, res) => {
    const v = parse(
      z.object({
        current_password: z.string().max(200),
        new_password: z.string().min(12).max(200),
      }),
      req,
    );
    const [u] = await query("SELECT * FROM users WHERE id=$1", [req.user.id]);
    if (!verifyPassword(v.current_password, u.password_hash))
      fail(400, "Current password is incorrect.");
    await transaction(async (db) => {
      await db.query(
        "UPDATE users SET password_hash=$1,must_change_password=false WHERE id=$2",
        [hashPassword(v.new_password), u.id],
      );
      await db.query(
        "DELETE FROM sessions WHERE user_id=$1 AND token_hash<>$2",
        [u.id, hash(req.cookies.mpc_session)],
      );
      await audit(db, u, "password_changed", "user", u.id);
    });
    res.json({ ok: true });
  }),
);
R.get(
  "/public/catalog",
  A(async (req, res) => {
    const [settings] = await query("SELECT * FROM clinic_settings WHERE id=1");
    // Keep private test fixtures out of the bookable clinic catalog for everyone.
    const doctors = await query(
      `SELECT d.id,d.name,d.qualification,d.specialization,d.bio,d.experience_years,d.consultation_fee_paise,d.image_url,p.name AS department,CASE WHEN u.role='physio' OR (u.role IS NULL AND concat_ws(' ',d.specialization,p.name) ~* 'physio') THEN 'physio' ELSE 'doctor' END AS clinician_type FROM doctors d LEFT JOIN users u ON u.id=d.user_id LEFT JOIN departments p ON p.id=d.department_id WHERE d.active=true AND d.is_demo=false AND d.name !~* $1 ORDER BY d.id`,
      [qaFixturePattern],
    );
    const tests = await query(
      `SELECT id,name,code,category,sample_type,turnaround_hours,preparation,price_paise,
         image_url,home_collection,component_ids,audience,list_price_paise
       FROM lab_tests t WHERE t.active AND NOT ${labPrivateSql} AND ${labPartsReadySql} ORDER BY t.name,t.id`,
      [qaFixturePattern],
    );
    const refreshments = await query(
      "SELECT id,name,category,price_paise,image_url,stock>0 AS available FROM refreshments WHERE active AND name !~* $1 ORDER BY name,id",
      [qaFixturePattern],
    );
    const programs = await query(
      "SELECT * FROM care_programs WHERE active=true ORDER BY id",
    );
    const {
      id: settingsId,
      name,
      tagline,
      address,
      phone,
      email,
      opening_hours,
      timezone,
      about_text,
      upi_id,
      upi_payee,
    } = settings;
    res.json({
      settings: {
        name,
        tagline,
        address,
        phone,
        email,
        opening_hours,
        timezone,
        about_text,
        upi_id,
        upi_payee,
        razorpay_enabled: Boolean(
          process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET,
        ),
        whatsapp_enabled: whatsappConfigHasOtpTemplate(),
      },
      doctors,
      tests,
      refreshments,
      programs,
    });
  }),
);
R.get(
  "/public/slots",
  A(async (req, res) => {
    const d = id.parse(req.query.doctor_id),
      day = date.parse(req.query.date);

    const slots = await query(
      `SELECT s.* FROM doctor_slots s JOIN doctors d ON d.id=s.doctor_id WHERE s.doctor_id=$1 AND (s.starts_at AT TIME ZONE 'Asia/Kolkata')::date=$2::date AND s.starts_at>now() AND s.available=true AND d.active=true AND d.is_demo=false AND d.name !~* $3 AND NOT EXISTS(SELECT 1 FROM appointments a WHERE a.slot_id=s.id AND a.status NOT IN ('cancelled','no_show')) ORDER BY s.starts_at`,
      [d, day, qaFixturePattern],
    );
    res.json(slots);
  }),
);
const book = bookVisit;
R.post(
  "/public/appointments",
  publicLimit,
  A(async (req, res) => {
    fail(401, "Sign in to your patient account to book an appointment.");
  }),
);
R.post(
  "/public/requests",
  publicLimit,
  A(async (req, res) => {
    const v = parse(
      z.object({
        name: text,
        phone,
        service: z.enum(["lab", "pharmacy", "physio", "callback", "program"]),
        message: note,
        consent: z.literal(true),
      }),
      req,
    );
    await query(
      "INSERT INTO service_requests(name,phone,service,message) VALUES($1,$2,$3,$4)",
      [v.name, v.phone, v.service, v.message],
    );
    res
      .status(201)
      .json({ ok: true, message: "Your request has been sent to reception." });
  }),
);
const staff = roles(...operations);
R.get(
  "/catalog",
  staff,
  A(async (req, res) => {
    const data = {};
    data.doctors = await query(
      `SELECT d.*,p.name AS department FROM doctors d LEFT JOIN departments p ON p.id=d.department_id ORDER BY d.id`,
    );
    data.tests = await query("SELECT * FROM lab_tests ORDER BY id");
    data.referrers = await query("SELECT * FROM referrers ORDER BY name");
    data.departments = await query("SELECT * FROM departments ORDER BY name");
    data.programs = await query("SELECT * FROM care_programs ORDER BY id");
    data.items = await query(
      "SELECT * FROM pharmacy_availability ORDER BY name",
    );
    data.suppliers = ["owner", "pharmacy", "inventory", "accountant"].includes(
      req.user.role,
    )
      ? await query("SELECT * FROM suppliers ORDER BY name")
      : [];
    if (hasPageOverrides(req.user)) {
      const allow = (pages, action) =>
        pages.some((page) => canUsePage(req.user, page, action));
      if (!allow(["inventory"], "read")) {
        data.items = allow(
          ["appointments", "inventory", "purchases", "pharmacy", "orders"],
          "write",
        )
          ? data.items
              .filter((item) => item.active)
              .map(
                ({
                  id,
                  name,
                  sku,
                  kind,
                  active,
                  tax_bps,
                  prescription_required,
                  selling_price_paise,
                  barcode,
                  pack,
                  hsn_code,
                  unit,
                  manufacturer,
                  mrp_paise,
                  next_price,
                  next_tax,
                  home_delivery,
                }) => ({
                  id,
                  name,
                  sku,
                  kind,
                  active,
                  tax_bps,
                  prescription_required,
                  selling_price_paise,
                  barcode,
                  pack,
                  hsn_code,
                  unit,
                  manufacturer,
                  mrp_paise,
                  next_price,
                  next_tax,
                  home_delivery,
                }),
              )
          : [];
      }
      if (
        !allow(["inventory", "purchases"], "write") &&
        !allow(["purchases"], "read")
      )
        data.suppliers = [];
      if (!allow(["lab", "lab-exchange"], "read") && !allow(["lab"], "write"))
        data.tests = [];
      if (!allow(["appointments", "patients", "lab", "pharmacy"], "write"))
        data.referrers = [];
    }
    res.json(data);
  }),
);
R.get(
  "/dashboard",
  staff,
  A(async (req, res) => {
    const role = req.user.role;
    let data = { role };
    if (["owner", "receptionist", "doctor", "physio"].includes(role)) {
      const did = ["doctor", "physio"].includes(role)
        ? await doctorId(req.user)
        : null;
      const cond = did
        ? " AND s.doctor_id=$1"
        : ["doctor", "physio"].includes(role)
          ? " AND false"
          : "";
      const params = did ? [did] : [];
      data.appointments = await query(
        `SELECT a.id,a.appointment_no,a.status,a.patient_id,COALESCE(p.name,a.requested_name) AS patient_name,s.starts_at,d.name AS doctor_name FROM appointments a JOIN doctor_slots s ON s.id=a.slot_id JOIN doctors d ON d.id=s.doctor_id LEFT JOIN patients p ON p.id=a.patient_id WHERE (s.starts_at AT TIME ZONE 'Asia/Kolkata')::date=(now() AT TIME ZONE 'Asia/Kolkata')::date ${cond} ORDER BY s.starts_at`,
        params,
      );
      data.queue = data.appointments.filter((a) =>
        ["arrived", "in_consultation"].includes(a.status),
      ).length;
    }
    if (["owner", "receptionist", "accountant"].includes(role)) {
      data.patient_count = Number(
        (await query("SELECT count(*) AS count FROM patients"))[0].count,
      );
      data.requests = Number(
        (
          await query(
            "SELECT count(*) AS count FROM appointments WHERE status='requested'",
          )
        )[0].count,
      );
      data.service_requests = Number(
        (
          await query(
            "SELECT count(*) AS count FROM service_requests WHERE status='new'",
          )
        )[0].count,
      );
    }
    if (
      ["owner", "accountant", "pharmacy", "lab", "lab_manager"].includes(role)
    ) {
      const kind =
        role === "pharmacy"
          ? "pharmacy"
          : ["lab", "lab_manager"].includes(role)
            ? "lab"
            : null;
      const filter = kind ? " AND i.kind=$1" : "";
      data.revenue = Number(
        (
          await query(
            `SELECT COALESCE(SUM(CASE WHEN p.kind='refund' THEN -p.amount_paise ELSE p.amount_paise END),0) AS n FROM payments p JOIN invoices i ON i.id=p.invoice_id WHERE (p.created_at AT TIME ZONE 'Asia/Kolkata')::date=(now() AT TIME ZONE 'Asia/Kolkata')::date ${filter}`,
            kind ? [kind] : [],
          )
        )[0].n,
      );
      data.outstanding = Number(
        (
          await query(
            `SELECT COALESCE(SUM(balance_paise),0) AS n FROM invoice_balances i WHERE true ${filter}`,
            kind ? [kind] : [],
          )
        )[0].n,
      );
    }
    if (["owner", "lab", "lab_manager"].includes(role))
      data.lab_pending = Number(
        (
          await query(
            "SELECT count(*) AS count FROM lab_orders WHERE status<>'released'",
          )
        )[0].count,
      );
    if (["owner", "inventory", "pharmacy"].includes(role)) {
      data.low_stock = await query(
        "SELECT * FROM pharmacy_availability WHERE available_stock<=reorder_level ORDER BY available_stock LIMIT 8",
      );
      data.expiring = await query(
        "SELECT b.*,i.name FROM inventory_batches b JOIN inventory_items i ON i.id=b.item_id WHERE b.quantity>0 AND b.expires_on<=CURRENT_DATE+60 ORDER BY b.expires_on LIMIT 8",
      );
    }
    res.json(data);
  }),
);
R.get(
  "/patients",
  roles(
    "owner",
    "receptionist",
    "doctor",
    "physio",
    "lab",
    "lab_manager",
    "pharmacy",
    "accountant",
  ),
  A(async (req, res) => {
    const search = String(req.query.q || "")
      .trim()
      .slice(0, 120);
    const page = Math.max(1, Number(req.query.page) || 1),
      limit = 30;
    let condition = "",
      params = [`%${search}%`, limit, (page - 1) * limit];
    if (["doctor", "physio"].includes(req.user.role)) {
      params.push((await doctorId(req.user)) || 0);
      condition =
        " AND (EXISTS(SELECT 1 FROM appointments a JOIN doctor_slots s ON s.id=a.slot_id WHERE a.patient_id=p.id AND s.doctor_id=$4) OR EXISTS(SELECT 1 FROM rehab_plans rp WHERE rp.patient_id=p.id AND rp.doctor_id=$4))";
    }
    if (["lab", "lab_manager"].includes(req.user.role))
      condition =
        " AND (EXISTS(SELECT 1 FROM lab_orders l WHERE l.patient_id=p.id) OR p.phone=$4 OR p.patient_no=$4)";
    if (["lab", "lab_manager"].includes(req.user.role)) {
      params.push(search);
    }
    const rows = await query(
      `SELECT p.id,p.patient_no,p.name,p.phone,p.date_of_birth,p.gender,p.category,count(*) OVER() AS total FROM patients p WHERE (p.name ILIKE $1 OR p.phone ILIKE $1 OR p.patient_no ILIKE $1) ${condition} ORDER BY p.id DESC LIMIT $2 OFFSET $3`,
      params,
    );
    await audit({ query }, req.user, "search", "patient", "", {
      page,
      result_count: rows.length,
    });
    res.json({ rows, total: Number(rows[0]?.total || 0), page });
  }),
);
R.post(
  "/patients",
  roles("owner", "receptionist", "lab", "lab_manager"),
  A(async (req, res) => {
    const v = parse(patientSchema, req);
    const p = await transaction(async (db) => {
      const [existing] = await db.query(
        "SELECT id,patient_no FROM patients WHERE phone=$1 AND lower(name)=lower($2) AND date_of_birth=$3",
        [v.phone, v.name, v.date_of_birth],
      );
      if (existing)
        fail(
          409,
          `This patient already exists as ${existing.patient_no}. Open their record instead.`,
        );
      const [p] = await db.query(
        `INSERT INTO patients(name,phone,date_of_birth,gender,email,address,emergency_contact,category,referrer_id,consent_at,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,now(),$10) RETURNING *`,
        [
          v.name,
          v.phone,
          v.date_of_birth,
          v.gender,
          v.email,
          v.address,
          v.emergency_contact,
          v.category,
          v.referrer_id || null,
          req.user.id,
        ],
      );
      await db.query(
        "UPDATE patients SET whatsapp_consent=$1,whatsapp_consent_at=CASE WHEN $1 THEN now() END WHERE id=$2",
        [v.whatsapp_consent === true, p.id],
      );
      await audit(db, req.user, "create", "patient", p.id);
      return p;
    });
    res.status(201).json(p);
  }),
);
R.patch(
  "/patients/:id",
  roles("owner", "receptionist"),
  A(async (req, res) => {
    const pid = id.parse(req.params.id),
      v = parse(patientSchema, req);
    const p = await transaction(async (db) => {
      const [p] = await db.query(
        "UPDATE patients SET name=$1,phone=$2,date_of_birth=$3,gender=$4,email=$5,address=$6,emergency_contact=$7,category=$8,referrer_id=$9,updated_at=now() WHERE id=$10 RETURNING *",
        [
          v.name,
          v.phone,
          v.date_of_birth,
          v.gender,
          v.email,
          v.address,
          v.emergency_contact,
          v.category,
          v.referrer_id || null,
          pid,
        ],
      );
      if (!p) fail(404, "Patient not found.");
      await db.query(
        "UPDATE patients SET whatsapp_consent=$1,whatsapp_consent_at=CASE WHEN $1 THEN COALESCE(whatsapp_consent_at,now()) ELSE NULL END WHERE id=$2",
        [v.whatsapp_consent, pid],
      );
      if (!v.whatsapp_consent)
        await db.query(
          "UPDATE notification_outbox SET status='cancelled' WHERE patient_id=$1 AND status IN ('pending','blocked')",
          [pid],
        );
      await audit(db, req.user, "update", "patient", pid);
      return { ...p, whatsapp_consent: v.whatsapp_consent };
    });
    res.json(p);
  }),
);
R.get(
  "/patients/:id",
  staff,
  A(async (req, res) => {
    const pid = id.parse(req.params.id);
    if (!(await canAccessPatient(req.user, pid)))
      fail(403, "This patient is outside your assigned work.");
    const [p] = await query(
      "SELECT p.*,r.name AS referrer_name FROM patients p LEFT JOIN referrers r ON r.id=p.referrer_id WHERE p.id=$1",
      [pid],
    );
    if (!p) fail(404, "Patient not found.");
    const clinical = ["owner", "doctor", "physio"].includes(req.user.role),
      finance = ["owner", "receptionist", "accountant"].includes(req.user.role);
    const data = { patient: p };
    const allowed = (page) =>
      !hasPageOverrides(req.user) || canUsePage(req.user, page, "read");
    if ((finance || clinical) && allowed("appointments"))
      data.appointments = await query(
        "SELECT a.*,s.starts_at,d.name AS doctor_name FROM appointments a JOIN doctor_slots s ON s.id=a.slot_id JOIN doctors d ON d.id=s.doctor_id WHERE a.patient_id=$1 ORDER BY s.starts_at DESC",
        [pid],
      );
    if (clinical && allowed("appointments"))
      data.encounters = await query(
        "SELECT e.*,d.name AS doctor_name FROM encounters e JOIN doctors d ON d.id=e.doctor_id WHERE e.patient_id=$1 ORDER BY e.created_at DESC",
        [pid],
      );
    if ((clinical || req.user.role === "pharmacy") && allowed("pharmacy"))
      data.prescriptions = await prescriptionList("WHERE p.patient_id=$1", [
        pid,
      ]);
    if (
      (clinical || ["lab", "lab_manager"].includes(req.user.role)) &&
      allowed("lab")
    )
      data.lab_orders = await query(
        "SELECT l.*,d.name AS doctor_name FROM lab_orders l LEFT JOIN doctors d ON d.id=l.doctor_id WHERE patient_id=$1 ORDER BY l.id DESC",
        [pid],
      );
    if (
      (finance || ["pharmacy", "lab", "lab_manager"].includes(req.user.role)) &&
      allowed("billing")
    )
      data.invoices = await query(
        `SELECT * FROM invoice_balances WHERE patient_id=$1 ${req.user.role === "pharmacy" ? "AND kind='pharmacy'" : ["lab", "lab_manager"].includes(req.user.role) ? "AND kind='lab'" : ""} ORDER BY id DESC`,
        [pid],
      );
    if (!finance && !clinical) {
      delete data.patient.address;
      delete data.patient.emergency_contact;
      delete data.patient.email;
    }
    await audit({ query }, req.user, "view", "patient", pid);
    res.json(data);
  }),
);
R.get(
  "/appointments",
  roles("owner", "receptionist", "doctor", "physio", "accountant"),
  A(async (req, res) => {
    let conditions = [],
      params = [];
    const add = (v) => {
      params.push(v);
      return "$" + params.length;
    };
    if (req.query.date)
      conditions.push(
        `(s.starts_at AT TIME ZONE 'Asia/Kolkata')::date=${add(date.parse(req.query.date))}::date`,
      );
    if (req.query.status)
      conditions.push(
        `a.status=${add(z.enum(["requested", "confirmed", "arrived", "in_consultation", "completed", "cancelled", "no_show"]).parse(req.query.status))}`,
      );
    if (["doctor", "physio"].includes(req.user.role))
      conditions.push(`s.doctor_id=${add((await doctorId(req.user)) || 0)}`);
    const rows = await query(
      `SELECT a.*,s.starts_at,s.ends_at,d.name AS doctor_name,d.id AS doctor_id,d.specialization,p.patient_no,i.id AS invoice_id,COALESCE(p.name,a.requested_name) AS patient_name FROM appointments a JOIN doctor_slots s ON s.id=a.slot_id JOIN doctors d ON d.id=s.doctor_id LEFT JOIN patients p ON p.id=a.patient_id LEFT JOIN invoices i ON i.appointment_id=a.id ${conditions.length ? "WHERE " + conditions.join(" AND ") : ""} ORDER BY s.starts_at DESC LIMIT 200`,
      params,
    );
    res.json(rows);
  }),
);
R.post(
  "/appointments",
  roles("owner", "receptionist"),
  A(async (req, res) => {
    const v = parse(appointmentSchema, req);
    res
      .status(201)
      .json(await transaction((db) => book(db, req.user, v, "frontdesk")));
  }),
);
R.patch(
  "/appointments/:id",
  roles("owner", "receptionist", "doctor", "physio"),
  A(async (req, res) => {
    const aid = id.parse(req.params.id);
    const v = parse(
      z.object({
        status: z.enum([
          "confirmed",
          "arrived",
          "in_consultation",
          "completed",
          "cancelled",
          "no_show",
        ]),
        patient_id: id.optional(),
      }),
      req,
    );
    const result = await transaction(async (db) => {
      await db.query(
        "SELECT id FROM invoices WHERE appointment_id=$1 FOR UPDATE",
        [aid],
      );
      const [a] = await db.query(
        "SELECT a.*,s.doctor_id FROM appointments a JOIN doctor_slots s ON s.id=a.slot_id WHERE a.id=$1 FOR UPDATE OF a",
        [aid],
      );
      if (!a) fail(404, "Appointment not found.");
      const isClinical = ["doctor", "physio"].includes(req.user.role);
      if (
        isClinical &&
        Number(a.doctor_id) !== Number(await doctorId(req.user, db))
      )
        fail(403, "This appointment is assigned to another clinician.");
      if (
        isClinical &&
        (!["in_consultation", "completed"].includes(v.status) || v.patient_id)
      )
        fail(403, "Reception handles registration and cancellations.");
      const transitions = {
        requested: ["confirmed", "cancelled"],
        confirmed: ["arrived", "cancelled", "no_show"],
        arrived: ["in_consultation", "cancelled"],
        in_consultation: ["completed"],
        completed: [],
        cancelled: [],
        no_show: [],
      };
      if (!transitions[a.status].includes(v.status))
        fail(409, `Cannot move from ${a.status} to ${v.status}.`);
      if (["in_consultation", "completed"].includes(v.status) && !isClinical)
        fail(403, "The assigned clinician updates consultation status.");
      if (
        ["arrived", "in_consultation", "completed"].includes(v.status) &&
        !(
          await db.query(
            "SELECT 1 FROM queue_tokens t JOIN invoice_balances i ON i.id=t.invoice_id WHERE t.appointment_id=$1 AND t.status NOT IN ('cancelled','skipped') AND i.balance_paise=0",
            [aid],
          )
        ).length
      )
        fail(409, "Confirm full payment and issue a token before check-in.");
      const patient = v.patient_id || a.patient_id;
      if (!patient && v.status !== "cancelled")
        fail(400, "Find or register the patient before confirming.");
      if (
        v.patient_id &&
        a.patient_id &&
        Number(v.patient_id) !== Number(a.patient_id)
      )
        fail(
          409,
          "A registered appointment cannot be reassigned to another patient.",
        );
      if (
        v.status === "completed" &&
        !(
          await db.query(
            "SELECT id FROM encounters WHERE appointment_id=$1 AND signed_at IS NOT NULL",
            [aid],
          )
        ).length
      )
        fail(409, "Sign the consultation notes before completing this visit.");
      const [row] = await db.query(
        "UPDATE appointments SET status=$1,patient_id=$2 WHERE id=$3 RETURNING *",
        [v.status, patient || null, aid],
      );
      await syncAppointmentToken(db, aid, v.status);
      if (["cancelled", "no_show"].includes(v.status))
        await voidUnpaidVisit(db, aid, "Visit " + v.status);
      await audit(db, req.user, "status_changed", "appointment", aid, {
        status: v.status,
      });
      return row;
    });
    res.json(result);
  }),
);
R.get(
  "/slots",
  roles("owner", "receptionist", "doctor", "physio"),
  A(async (req, res) => {
    const did = id.parse(req.query.doctor_id);
    if (
      ["doctor", "physio"].includes(req.user.role) &&
      Number(await doctorId(req.user)) !== did
    )
      fail(403, "Only your availability is accessible.");
    const rows = await query(
      `SELECT s.*,a.id AS appointment_id,a.status FROM doctor_slots s LEFT JOIN appointments a ON a.slot_id=s.id AND a.status NOT IN ('cancelled','no_show') WHERE s.doctor_id=$1 AND s.starts_at>=now()-interval '1 day' ORDER BY s.starts_at LIMIT 500`,
      [did],
    );
    res.json(rows);
  }),
);
R.post(
  "/slots",
  roles("owner", "receptionist", "doctor", "physio"),
  A(async (req, res) => {
    const v = parse(
      z.object({
        doctor_id: id,
        date,
        start: z.string().regex(/^\d{2}:\d{2}$/),
        end: z.string().regex(/^\d{2}:\d{2}$/),
        minutes: z.coerce.number().int().min(10).max(120),
      }),
      req,
    );
    if (
      ["doctor", "physio"].includes(req.user.role) &&
      Number(await doctorId(req.user)) !== v.doctor_id
    )
      fail(403, "You can set only your availability.");
    const start = new Date(`${v.date}T${v.start}:00+05:30`),
      end = new Date(`${v.date}T${v.end}:00+05:30`);
    if (
      isNaN(+start) ||
      isNaN(+end) ||
      end <= start ||
      end - start > 12 * 3600000 ||
      start < new Date()
    )
      fail(400, "Choose a valid future time range up to 12 hours.");
    const rows = await transaction(async (db) => {
      if (
        !(
          await db.query("SELECT id FROM doctors WHERE id=$1 FOR UPDATE", [
            v.doctor_id,
          ])
        ).length
      )
        fail(404, "Doctor not found.");
      const created = [];
      for (
        let t = +start;
        t + v.minutes * 60000 <= +end;
        t += v.minutes * 60000
      ) {
        const a = new Date(t).toISOString(),
          b = new Date(t + v.minutes * 60000).toISOString();
        if (
          (
            await db.query(
              "SELECT id FROM doctor_slots WHERE doctor_id=$1 AND starts_at<$3 AND ends_at>$2",
              [v.doctor_id, a, b],
            )
          ).length
        )
          continue;
        const [s] = await db.query(
          "INSERT INTO doctor_slots(doctor_id,starts_at,ends_at) VALUES($1,$2,$3) RETURNING *",
          [v.doctor_id, a, b],
        );
        created.push(s);
      }
      await audit(db, req.user, "availability_added", "doctor", v.doctor_id, {
        slots: created.length,
      });
      return created;
    });
    res.status(201).json(rows);
  }),
);
R.patch(
  "/slots/:id",
  roles("owner", "receptionist", "doctor", "physio"),
  A(async (req, res) => {
    const sid = id.parse(req.params.id);
    const v = parse(z.object({ available: z.boolean() }), req);
    await transaction(async (db) => {
      const [s] = await db.query(
        "SELECT * FROM doctor_slots WHERE id=$1 FOR UPDATE",
        [sid],
      );
      if (!s) fail(404, "Slot not found.");
      if (
        ["doctor", "physio"].includes(req.user.role) &&
        Number(await doctorId(req.user, db)) !== Number(s.doctor_id)
      )
        fail(403, "Only your slots may be changed.");
      if (
        (
          await db.query(
            "SELECT id FROM appointments WHERE slot_id=$1 AND status NOT IN ('cancelled','no_show')",
            [sid],
          )
        ).length
      )
        fail(409, "Cancel the booked appointment before blocking this slot.");
      await db.query("UPDATE doctor_slots SET available=$1 WHERE id=$2", [
        v.available,
        sid,
      ]);
      await audit(db, req.user, "availability_changed", "slot", sid, v);
    });
    res.json({ ok: true });
  }),
);
R.get(
  "/encounters/:appointmentId",
  roles("owner", "doctor", "physio"),
  A(async (req, res) => {
    const aid = id.parse(req.params.appointmentId);
    const [a] = await query(
      "SELECT a.*,s.doctor_id FROM appointments a JOIN doctor_slots s ON s.id=a.slot_id WHERE a.id=$1",
      [aid],
    );
    if (!a) fail(404, "Appointment not found.");
    if (
      req.user.role !== "owner" &&
      Number(await doctorId(req.user)) !== Number(a.doctor_id)
    )
      fail(403, "This is not your consultation.");
    const [e] = await query(
      "SELECT * FROM encounters WHERE appointment_id=$1",
      [aid],
    );
    res.json(e || null);
  }),
);
R.post(
  "/encounters",
  roles("doctor", "physio"),
  A(async (req, res) => {
    const v = parse(
      z.object({
        appointment_id: id,
        complaint: note,
        diagnosis: note,
        clinical_notes: note,
        allergies: note,
        vitals: z
          .object({
            bp: z.string().max(30).optional(),
            pulse: z.string().max(20).optional(),
            temperature: z.string().max(20).optional(),
            weight: z.string().max(20).optional(),
            spo2: z.string().max(20).optional(),
          })
          .default({}),
        follow_up_date: date.nullable().optional(),
        sign: z.boolean().default(false),
      }),
      req,
    );
    const result = await transaction(async (db) => {
      await db.query(
        "SELECT id FROM invoices WHERE appointment_id=$1 FOR UPDATE",
        [v.appointment_id],
      );
      const [a] = await db.query(
        "SELECT a.*,s.doctor_id FROM appointments a JOIN doctor_slots s ON s.id=a.slot_id WHERE a.id=$1 FOR UPDATE OF a",
        [v.appointment_id],
      );
      if (!a || !a.patient_id)
        fail(400, "The visit must have a registered patient.");
      if (Number(await doctorId(req.user, db)) !== Number(a.doctor_id))
        fail(403, "Only the assigned clinician can write notes.");
      if (a.status !== "in_consultation")
        fail(409, "Start the consultation before saving notes.");
      const [old] = await db.query(
        "SELECT * FROM encounters WHERE appointment_id=$1",
        [a.id],
      );
      if (old?.signed_at) fail(409, "Signed notes are locked.");
      if (v.sign && (!v.complaint || !v.diagnosis))
        fail(400, "Add the complaint and diagnosis before signing.");
      const [e] = await db.query(
        `INSERT INTO encounters(appointment_id,patient_id,doctor_id,complaint,diagnosis,clinical_notes,allergies,vitals,follow_up_date,signed_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,CASE WHEN $10 THEN now() ELSE NULL END) ON CONFLICT(appointment_id) DO UPDATE SET complaint=$4,diagnosis=$5,clinical_notes=$6,allergies=$7,vitals=$8,follow_up_date=$9,signed_at=CASE WHEN $10 THEN now() ELSE NULL END,updated_at=now() RETURNING *`,
        [
          a.id,
          a.patient_id,
          a.doctor_id,
          v.complaint,
          v.diagnosis,
          v.clinical_notes,
          v.allergies,
          JSON.stringify(v.vitals),
          v.follow_up_date || null,
          v.sign,
        ],
      );
      await audit(db, req.user, v.sign ? "sign" : "save", "encounter", e.id);
      return e;
    });
    res.status(201).json(result);
  }),
);
async function prescriptionList(where = "", params = []) {
  const rows = await query(
    `SELECT p.*,pt.name AS patient_name,pt.patient_no,d.name AS doctor_name FROM prescriptions p JOIN patients pt ON pt.id=p.patient_id JOIN doctors d ON d.id=p.doctor_id ${where} ORDER BY p.id DESC LIMIT 150`,
    params,
  );
  for (const p of rows)
    p.items = await query(
      "SELECT pi.*,i.name,i.generic_name FROM prescription_items pi JOIN inventory_items i ON i.id=pi.item_id WHERE pi.prescription_id=$1",
      [p.id],
    );
  return rows;
}
R.get(
  "/prescriptions",
  roles("owner", "doctor", "physio", "pharmacy"),
  A(async (req, res) => {
    let where = "",
      params = [];
    if (["doctor", "physio"].includes(req.user.role)) {
      where = "WHERE p.doctor_id=$1";
      params = [(await doctorId(req.user)) || 0];
    }
    res.json(await prescriptionList(where, params));
  }),
);
R.post(
  "/prescriptions",
  roles("doctor", "physio"),
  A(async (req, res) => {
    const v = parse(
      z.object({
        encounter_id: id,
        notes: note,
        items: z
          .array(
            z.object({
              item_id: id,
              dosage: text,
              frequency: text,
              duration: text,
              instructions: note,
              quantity: z.coerce.number().int().min(1).max(1000),
            }),
          )
          .min(1)
          .max(30),
      }),
      req,
    );
    if (new Set(v.items.map((i) => i.item_id)).size !== v.items.length)
      fail(400, "Add each medicine once.");
    const p = await transaction(async (db) => {
      const [e] = await db.query("SELECT * FROM encounters WHERE id=$1", [
        v.encounter_id,
      ]);
      if (!e || Number(e.doctor_id) !== Number(await doctorId(req.user, db)))
        fail(403, "Only the treating clinician can prescribe.");
      if (req.user.role === "physio")
        fail(403, "Physiotherapists do not have medicine prescribing access.");
      const [p] = await db.query(
        "INSERT INTO prescriptions(encounter_id,patient_id,doctor_id,notes) VALUES($1,$2,$3,$4) RETURNING *",
        [e.id, e.patient_id, e.doctor_id, v.notes],
      );
      for (const i of v.items) {
        const [m] = await db.query(
          "SELECT id FROM inventory_items WHERE id=$1 AND kind='medicine' AND active=true",
          [i.item_id],
        );
        if (!m) fail(400, "Medicine is not available in the formulary.");
        await db.query(
          "INSERT INTO prescription_items(prescription_id,item_id,dosage,frequency,duration,instructions,quantity) VALUES($1,$2,$3,$4,$5,$6,$7)",
          [
            p.id,
            i.item_id,
            i.dosage,
            i.frequency,
            i.duration,
            i.instructions,
            i.quantity,
          ],
        );
      }
      await audit(db, req.user, "create", "prescription", p.id);
      return p;
    });
    res.status(201).json(p);
  }),
);
R.get(
  "/lab-orders",
  roles("owner", "receptionist", "doctor", "physio", "lab", "lab_manager"),
  A(async (req, res) => {
    let cond = "",
      params = [];
    if (["doctor", "physio"].includes(req.user.role)) {
      cond = "WHERE l.doctor_id=$1";
      params = [(await doctorId(req.user)) || 0];
    }
    const orders = await query(
      `SELECT l.*,(SELECT starts_at FROM collection_slots WHERE id=l.collection_slot_id) AS collection_at,p.name AS patient_name,p.patient_no,p.phone,d.name AS doctor_name,r.name AS referrer_name,(SELECT name FROM lab_partners WHERE id=l.partner_id) AS partner_name,(SELECT id FROM invoices WHERE lab_order_id=l.id) AS invoice_id,(SELECT balance_paise FROM invoice_balances WHERE lab_order_id=l.id) AS balance_paise FROM lab_orders l JOIN patients p ON p.id=l.patient_id LEFT JOIN doctors d ON d.id=l.doctor_id LEFT JOIN referrers r ON r.id=l.referrer_id ${cond} ORDER BY l.id DESC LIMIT 200`,
      params,
    );
    for (const l of orders) {
      l.items = await query(
        "SELECT li.*,t.name,t.sample_type,t.reference_note FROM lab_order_items li JOIN lab_tests t ON t.id=li.test_id WHERE li.order_id=$1",
        [l.id],
      );
      if (req.user.role === "receptionist")
        l.items = l.items.map(
          ({ result, units, reference_range, flag, ...x }) => x,
        );
    }
    res.json(orders);
  }),
);
R.patch(
  "/lab-orders/:id",
  roles("lab", "lab_manager"),
  A(async (req, res) => {
    const lid = id.parse(req.params.id);
    const v = parse(
      z.object({
        status: z.enum([
          "collected",
          "processing",
          "awaiting_review",
          "released",
        ]),
        results: z
          .array(
            z.object({
              id,
              result: text,
              units: z.string().max(80).default(""),
              reference_range: z.string().max(300).default(""),
              flag: z.enum([
                "normal",
                "low",
                "high",
                "critical",
                "not_applicable",
              ]),
            }),
          )
          .optional(),
      }),
      req,
    );
    await transaction(async (db) => {
      const [l] = await db.query(
        "SELECT * FROM lab_orders WHERE id=$1 FOR UPDATE",
        [lid],
      );
      if (!l) fail(404, "Lab order not found.");
      const next = {
        ordered: "collected",
        collected: "processing",
        processing: "awaiting_review",
        awaiting_review: "released",
      };
      if (next[l.status] !== v.status)
        fail(
          409,
          "Follow the sample, processing, review and release sequence.",
        );
      if (v.status === "released") {
        const [bill] = await db.query(
          "SELECT * FROM invoice_balances WHERE lab_order_id=$1",
          [lid],
        );
        if (!bill || Number(bill.balance_paise) > 0 || bill.voided_at)
          fail(409, "Full payment is required before releasing the report.");
        if (req.user.role !== "lab_manager")
          fail(403, "A lab reviewer must release this report.");
        if (Number(l.results_entered_by) === Number(req.user.id))
          fail(409, "A different lab reviewer must verify these results.");
        await db.query(
          "UPDATE lab_orders SET status='released',reviewed_by=$1,released_at=now() WHERE id=$2",
          [req.user.id, lid],
        );
      } else if (v.status === "awaiting_review") {
        const existing = await db.query(
          "SELECT id FROM lab_order_items WHERE order_id=$1",
          [lid],
        );
        if (
          !v.results ||
          v.results.length !== existing.length ||
          new Set(v.results.map((r) => r.id)).size !== existing.length ||
          !v.results.every((r) => existing.some((i) => Number(i.id) === r.id))
        )
          fail(400, "Provide a result for every test exactly once.");
        for (const r of v.results)
          await db.query(
            "UPDATE lab_order_items SET result=$1,units=$2,reference_range=$3,flag=$4 WHERE id=$5 AND order_id=$6",
            [r.result, r.units, r.reference_range, r.flag, r.id, lid],
          );
        await db.query(
          "UPDATE lab_orders SET status='awaiting_review',results_entered_by=$1 WHERE id=$2",
          [req.user.id, lid],
        );
      } else
        await db.query(
          "UPDATE lab_orders SET status=$1,collected_at=CASE WHEN $1='collected' THEN now() ELSE collected_at END,collected_by=CASE WHEN $1='collected' THEN $2 ELSE collected_by END WHERE id=$3",
          [v.status, req.user.id, lid],
        );
      await audit(db, req.user, v.status, "lab_order", lid);
    });
    res.json({ ok: true });
  }),
);
R.get(
  "/inventory",
  roles("owner", "pharmacy", "inventory"),
  A(async (req, res) => {
    if (req.query.ledger === "1") {
      const before = req.query.before ? id.parse(req.query.before) : null;
      const term = z
        .string()
        .trim()
        .max(200)
        .parse(req.query.term || "");
      const page = await query(
        `SELECT m.*,i.name,i.sku,i.barcode,i.image_url,b.batch_no,u.name AS actor,s.name AS supplier_name,p.bill_number
 FROM stock_movements m JOIN inventory_batches b ON b.id=m.batch_id JOIN inventory_items i ON i.id=b.item_id JOIN users u ON u.id=m.created_by
 LEFT JOIN suppliers s ON s.id=b.supplier_id LEFT JOIN purchase_bills p ON p.id=b.purchase_bill_id
 WHERE ($1::bigint IS NULL OR m.id<$1) AND ($2::text='' OR strpos(lower(concat_ws(' ',i.name,i.sku,i.generic_name,i.barcode,i.hsn_code,i.manufacturer,b.batch_no,s.name,p.bill_number,m.invoice_id,m.kind,m.reason,u.name,m.created_at::date)),lower($2))>0)
 ORDER BY m.id DESC LIMIT 101`,
        [before, term],
      );
      return res.json({ rows: page.slice(0, 100), more: page.length > 100 });
    }
    const items = await query(
      "SELECT * FROM pharmacy_availability ORDER BY name",
    );
    const batches = await query(
      "SELECT b.*,i.name,i.sku,i.barcode,i.manufacturer,i.image_url,s.name AS supplier_name,p.bill_number FROM inventory_batches b JOIN inventory_items i ON i.id=b.item_id LEFT JOIN suppliers s ON s.id=b.supplier_id LEFT JOIN purchase_bills p ON p.id=b.purchase_bill_id ORDER BY b.expires_on",
    );
    const movements = await query(
      "SELECT m.*,i.name,i.sku,i.barcode,i.image_url,b.batch_no,u.name AS actor,s.name AS supplier_name,p.bill_number FROM stock_movements m JOIN inventory_batches b ON b.id=m.batch_id JOIN inventory_items i ON i.id=b.item_id JOIN users u ON u.id=m.created_by LEFT JOIN suppliers s ON s.id=b.supplier_id LEFT JOIN purchase_bills p ON p.id=b.purchase_bill_id ORDER BY m.id DESC LIMIT 500",
    );
    res.json({ items, batches, movements });
  }),
);
R.post(
  "/inventory/adjust",
  roles("owner", "inventory", "pharmacy"),
  A(async (req, res) => {
    const v = parse(
      z.object({
        batch_id: id,
        expected_quantity: z.number().int().nonnegative().optional(),
        quantity: z.coerce
          .number()
          .int()
          .min(-100000)
          .max(100000)
          .refine((n) => n !== 0),
        reason: z.string().trim().min(5).max(500),
      }),
      req,
    );
    await transaction(async (db) => {
      const [b0] = await db.query(
        "SELECT item_id FROM inventory_batches WHERE id=$1",
        [v.batch_id],
      );
      if (!b0) fail(404, "Batch not found.");
      await db.query("SELECT id FROM inventory_items WHERE id=$1 FOR UPDATE", [
        b0.item_id,
      ]);
      const [b] = await db.query(
        "SELECT * FROM inventory_batches WHERE id=$1 FOR UPDATE",
        [v.batch_id],
      );
      if (req.user.role === "pharmacy" && v.expected_quantity === undefined)
        fail(403, "Enter the current count to adjust stock.");
      if (
        v.expected_quantity !== undefined &&
        v.expected_quantity !== Number(b.quantity)
      )
        fail(409, "Stock changed. Refresh and recount this batch.");
      if (v.quantity < 0 && b.expires_on >= dayIST()) {
        const [av] = await db.query(
          "SELECT available_stock FROM pharmacy_availability WHERE id=$1",
          [b.item_id],
        );
        if (Number(av.available_stock) + v.quantity < 0)
          fail(
            409,
            "This reduction would use reserved stock. Review pending orders first.",
          );
      }
      if (Number(b.quantity) + v.quantity < 0)
        fail(409, "Adjustment would make stock negative.");
      await db.query(
        "UPDATE inventory_batches SET quantity=quantity+$1 WHERE id=$2",
        [v.quantity, v.batch_id],
      );
      await db.query(
        "INSERT INTO stock_movements(batch_id,quantity,kind,reason,created_by) VALUES($1,$2,'adjustment',$3,$4)",
        [v.batch_id, v.quantity, v.reason, req.user.id],
      );
      await audit(db, req.user, "adjust", "stock", v.batch_id, {
        quantity: v.quantity,
      });
    });
    res.json({ ok: true });
  }),
);
R.post(
  "/pharmacy/sales",
  roles("owner", "pharmacy"),
  A(async (req, res) => {
    const v = parse(
      z.object({
        patient_id: id,
        prescription_id: id.nullable().optional(),
        doctor_id: id.nullable().optional(),
        referrer_id: id.nullable().optional(),
        request_key: z.string().uuid().optional(),
        discount_paise: money.default(0),
        items: z
          .array(
            z.object({
              item_id: id,
              quantity: z.coerce.number().int().min(1).max(10000),
            }),
          )
          .min(1)
          .max(100),
      }),
      req,
    );
    if (req.user.role !== "owner" && v.discount_paise > 0)
      fail(403, "Only the owner can approve a discount.");
    res.status(201).json(await transaction((db) => dispense(db, req.user, v)));
  }),
);
const financeRoles = [
  "owner",
  "receptionist",
  "pharmacy",
  "lab",
  "lab_manager",
  "accountant",
];
function billScope(user) {
  return user.role === "pharmacy"
    ? "pharmacy"
    : ["lab", "lab_manager"].includes(user.role)
      ? "lab"
      : null;
}
R.get(
  "/invoices",
  roles(...financeRoles),
  A(async (req, res) => {
    const params = [],
      conditions = [];
    const kind = billScope(req.user) || req.query.kind;
    if (kind) {
      params.push(
        z.enum(["pharmacy", "lab", "consultation", "physio"]).parse(kind),
      );
      conditions.push("i.kind=$" + params.length);
    }
    if (req.query.q) {
      params.push("%" + String(req.query.q).slice(0, 100) + "%");
      conditions.push(
        `(i.invoice_no ILIKE $${params.length} OR p.name ILIKE $${params.length} OR p.patient_no ILIKE $${params.length})`,
      );
    }
    const rows = await query(
      `SELECT i.*,p.name AS patient_name,p.patient_no,d.name AS doctor_name FROM invoice_balances i LEFT JOIN patients p ON p.id=i.patient_id LEFT JOIN doctors d ON d.id=i.doctor_id ${conditions.length ? "WHERE " + conditions.join(" AND ") : ""} ORDER BY i.id DESC LIMIT 200`,
      params,
    );
    res.json(rows);
  }),
);
R.get(
  "/invoices/:id",
  roles(...financeRoles),
  A(async (req, res) => {
    const iid = id.parse(req.params.id);
    const [i] = await query(
      "SELECT i.*,(SELECT seller_snapshot FROM invoices WHERE id=i.id) AS seller,p.name AS patient_name,p.patient_no,p.phone,d.name AS doctor_name,r.name AS referrer_name FROM invoice_balances i LEFT JOIN patients p ON p.id=i.patient_id LEFT JOIN doctors d ON d.id=i.doctor_id LEFT JOIN referrers r ON r.id=i.referrer_id WHERE i.id=$1",
      [iid],
    );
    if (!i) fail(404, "Invoice not found.");
    if (billScope(req.user) && billScope(req.user) !== i.kind)
      fail(403, "This invoice belongs to another department.");
    const items = await query(
      "SELECT * FROM invoice_items WHERE invoice_id=$1 ORDER BY id",
      [iid],
    );
    const payments = await query(
      "SELECT p.*,u.name AS recorded_by FROM payments p JOIN users u ON u.id=p.created_by WHERE invoice_id=$1 ORDER BY p.id",
      [iid],
    );
    const batches = await query(
      "SELECT m.id,m.quantity,b.batch_no,b.expires_on,ii.name FROM stock_movements m JOIN inventory_batches b ON b.id=m.batch_id JOIN inventory_items ii ON ii.id=b.item_id WHERE m.invoice_id=$1",
      [iid],
    );
    await audit({ query }, req.user, "view", "invoice", iid);
    res.json({ invoice: i, items, payments, batches });
  }),
);
R.post(
  "/invoices/consultation",
  roles("owner", "receptionist", "accountant"),
  A(async (req, res) => {
    const v = parse(z.object({ appointment_id: id }), req);
    const invoice = await transaction(async (db) => {
      const [existing] = await db.query(
        "SELECT * FROM invoices WHERE appointment_id=$1",
        [v.appointment_id],
      );
      if (existing) return existing;
      const [a] = await db.query(
        "SELECT a.*,d.id AS doctor_id,d.name AS doctor_name,d.consultation_fee_paise FROM appointments a JOIN doctor_slots s ON s.id=a.slot_id JOIN doctors d ON d.id=s.doctor_id WHERE a.id=$1 FOR UPDATE OF a",
        [v.appointment_id],
      );
      if (!a || !a.patient_id)
        fail(400, "Confirm the appointment and patient first.");
      if (["cancelled", "no_show"].includes(a.status))
        fail(409, "Cannot bill a cancelled or missed appointment.");
      return createInvoice(db, req.user, {
        patient_id: a.patient_id,
        doctor_id: a.doctor_id,
        referrer_id: a.referrer_id,
        kind: "consultation",
        appointment_id: a.id,
        items: [
          {
            description: "Consultation: " + a.doctor_name,
            quantity: 1,
            unit_price_paise: Number(a.consultation_fee_paise),
          },
        ],
      });
    });
    res.status(201).json(invoice);
  }),
);
R.get(
  "/rehab",
  roles("owner", "doctor", "physio", "receptionist"),
  A(async (req, res) => {
    const did = ["doctor", "physio"].includes(req.user.role)
      ? (await doctorId(req.user)) || 0
      : null;
    const rows = await query(
      `SELECT r.*,p.name AS patient_name,p.patient_no,d.name AS doctor_name,(SELECT count(*) FROM rehab_sessions s WHERE s.plan_id=r.id) AS completed_sessions FROM rehab_plans r JOIN patients p ON p.id=r.patient_id JOIN doctors d ON d.id=r.doctor_id ${did !== null ? "WHERE r.doctor_id=$1" : ""} ORDER BY r.id DESC`,
      did !== null ? [did] : [],
    );
    for (const r of rows) {
      r.sessions = await query(
        "SELECT * FROM rehab_sessions WHERE plan_id=$1 ORDER BY session_date",
        [r.id],
      );
      if (req.user.role === "receptionist") {
        delete r.goals;
        r.sessions = r.sessions.map(({ notes, pain_score, ...s }) => s);
      }
    }
    res.json(rows);
  }),
);
R.post(
  "/rehab",
  roles("doctor", "physio"),
  A(async (req, res) => {
    const v = parse(
      z.object({
        patient_id: id,
        title: text,
        goals: note,
        planned_sessions: z.coerce.number().int().min(1).max(100),
        session_fee_paise: money,
      }),
      req,
    );
    if (!(await canAccessPatient(req.user, v.patient_id)))
      fail(403, "Patient is outside your assigned work.");
    const [r] = await query(
      "INSERT INTO rehab_plans(patient_id,doctor_id,title,goals,planned_sessions,session_fee_paise) VALUES($1,$2,$3,$4,$5,$6) RETURNING *",
      [
        v.patient_id,
        await doctorId(req.user),
        v.title,
        v.goals,
        v.planned_sessions,
        v.session_fee_paise,
      ],
    );
    await audit({ query }, req.user, "create", "rehab_plan", r.id);
    res.status(201).json(r);
  }),
);
R.post(
  "/rehab/:id/sessions",
  roles("doctor", "physio"),
  A(async (req, res) => {
    const rid = id.parse(req.params.id),
      v = parse(
        z.object({
          session_date: date,
          notes: text,
          pain_score: z.coerce.number().int().min(0).max(10),
        }),
        req,
      );
    if (
      v.session_date >
      new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" })
    )
      fail(400, "Record completed sessions only.");
    const s = await transaction(async (db) => {
      const [r] = await db.query(
        "SELECT * FROM rehab_plans WHERE id=$1 FOR UPDATE",
        [rid],
      );
      if (!r || Number(r.doctor_id) !== Number(await doctorId(req.user, db)))
        fail(403, "Only the assigned clinician can record sessions.");
      const [count] = await db.query(
        "SELECT count(*) AS n FROM rehab_sessions WHERE plan_id=$1",
        [rid],
      );
      if (
        r.status !== "active" ||
        Number(count.n) >= Number(r.planned_sessions)
      )
        fail(409, "This treatment plan is no longer active.");
      const inv = await createInvoice(db, req.user, {
        patient_id: r.patient_id,
        doctor_id: r.doctor_id,
        kind: "physio",
        items: [
          {
            description: r.title + " session",
            quantity: 1,
            unit_price_paise: Number(r.session_fee_paise),
          },
        ],
      });
      const [s] = await db.query(
        "INSERT INTO rehab_sessions(plan_id,session_date,notes,pain_score,invoice_id,created_by) VALUES($1,$2,$3,$4,$5,$6) RETURNING *",
        [rid, v.session_date, v.notes, v.pain_score, inv.id, req.user.id],
      );
      if (Number(count.n) + 1 >= Number(r.planned_sessions))
        await db.query(
          "UPDATE rehab_plans SET status='completed' WHERE id=$1",
          [rid],
        );
      await audit(db, req.user, "complete", "rehab_session", s.id);
      return s;
    });
    res.status(201).json(s);
  }),
);
R.get(
  "/requests",
  roles("owner", "receptionist"),
  A(async (req, res) =>
    res.json(
      await query("SELECT * FROM service_requests ORDER BY id DESC LIMIT 200"),
    ),
  ),
);
R.patch(
  "/requests/:id",
  roles("owner", "receptionist"),
  A(async (req, res) => {
    const v = parse(
      z.object({ status: z.enum(["new", "contacted", "resolved"]) }),
      req,
    );
    const [r] = await query(
      "UPDATE service_requests SET status=$1,assigned_to=$2 WHERE id=$3 RETURNING *",
      [v.status, req.user.id, id.parse(req.params.id)],
    );
    if (!r) fail(404, "Request not found.");
    await audit(
      { query },
      req.user,
      "status_changed",
      "service_request",
      r.id,
      { status: v.status },
    );
    res.json(r);
  }),
);
R.get(
  "/admin/analytics",
  roles("owner", "accountant"),
  A(async (req, res) => {
    const from = date.parse(
        req.query.from ||
          new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(
            new Date(Date.now() - 29 * 86400000),
          ),
      ),
      to = date.parse(
        req.query.to ||
          new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(
            new Date(),
          ),
      );
    if (from > to) fail(400, "Start date must be before end date.");
    const revenue = await query(
      `SELECT i.kind,COALESCE(SUM(CASE WHEN p.kind='refund' THEN -p.amount_paise ELSE p.amount_paise END),0) AS revenue_paise,count(*) AS transactions FROM payments p JOIN invoices i ON i.id=p.invoice_id WHERE (p.created_at AT TIME ZONE 'Asia/Kolkata')::date BETWEEN $1::date AND $2::date GROUP BY i.kind`,
      [from, to],
    );
    const trend = await query(
      `SELECT (p.created_at AT TIME ZONE 'Asia/Kolkata')::date AS day,SUM(CASE WHEN p.kind='refund' THEN -p.amount_paise ELSE p.amount_paise END) AS amount_paise FROM payments p WHERE (p.created_at AT TIME ZONE 'Asia/Kolkata')::date BETWEEN $1::date AND $2::date GROUP BY day ORDER BY day`,
      [from, to],
    );
    const doctors = await query(
      `SELECT d.id,d.name,d.specialization,count(DISTINCT a.id) AS visits,COALESCE((SELECT sum(i.total_paise) FROM invoices i WHERE i.doctor_id=d.id AND (i.created_at AT TIME ZONE 'Asia/Kolkata')::date BETWEEN $1::date AND $2::date),0) AS billed_paise FROM doctors d LEFT JOIN doctor_slots s ON s.doctor_id=d.id LEFT JOIN appointments a ON a.slot_id=s.id AND (s.starts_at AT TIME ZONE 'Asia/Kolkata')::date BETWEEN $1::date AND $2::date GROUP BY d.id ORDER BY visits DESC`,
      [from, to],
    );
    const referrals = await query(
      `SELECT r.name,r.kind,count(DISTINCT p.id) AS patients,COALESCE((SELECT sum(i.total_paise) FROM invoices i WHERE i.referrer_id=r.id AND (i.created_at AT TIME ZONE 'Asia/Kolkata')::date BETWEEN $1::date AND $2::date),0) AS billed_paise FROM referrers r LEFT JOIN patients p ON p.referrer_id=r.id GROUP BY r.id ORDER BY patients DESC`,
      [from, to],
    );
    res.json({ from, to, revenue, trend, doctors, referrals });
  }),
);
R.get(
  "/admin/audit",
  roles("owner"),
  A(async (req, res) =>
    res.json(
      await query(
        "SELECT a.*,u.name AS actor,u.role FROM audit_logs a LEFT JOIN users u ON u.id=a.actor_id ORDER BY a.id DESC LIMIT 300",
      ),
    ),
  ),
);
R.get(
  "/admin/users",
  roles("owner"),
  A(async (req, res) =>
    res.json(
      await query(
        "SELECT id,name,email,role,active,must_change_password,created_at,page_access FROM users WHERE role<>'patient' ORDER BY id",
      ),
    ),
  ),
);
R.post(
  "/admin/users",
  roles("owner"),
  A(async (req, res) => {
    const v = parse(
      z.object({
        name: text,
        email: z
          .string()
          .email()
          .transform((s) => s.toLowerCase()),
        password: z.string().min(12).max(200),
        role: z.enum(operations),
        page_access: pageAccessSchema.default({}),
      }),
      req,
    );
    validatePageAccess(v.role, v.page_access);
    const [u] = await query(
      "INSERT INTO users(name,email,password_hash,role,page_access) VALUES($1,$2,$3,$4,$5) RETURNING id,name,email,role,active,page_access",
      [v.name, v.email, hashPassword(v.password), v.role, v.page_access],
    );
    await audit({ query }, req.user, "create", "user", u.id, {
      role: u.role,
      page_access: u.page_access,
    });
    res.status(201).json(u);
  }),
);
R.patch(
  "/admin/users/:id",
  roles("owner"),
  A(async (req, res) => {
    const uid = id.parse(req.params.id),
      v = parse(
        z.object({
          active: z.boolean().optional(),
          role: z.enum(operations).optional(),
          page_access: pageAccessSchema.optional(),
          password: z.string().min(12).max(200).optional(),
        }),
        req,
      );
    if (uid === Number(req.user.id))
      fail(
        400,
        "Use your password settings for your own account. Ask another owner to change your role.",
      );
    await transaction(async (db) => {
      const [old] = await db.query(
        "SELECT * FROM users WHERE id=$1 FOR UPDATE",
        [uid],
      );
      if (!old) fail(404, "User not found.");
      if (old.role === "patient")
        fail(400, "Manage patient accounts in the patient registry.");
      const role = v.role || old.role;
      const pageAccess =
        v.page_access ?? (role === old.role ? old.page_access : {});
      validatePageAccess(role, pageAccess);
      if (v.role && v.role !== old.role)
        await db.query("UPDATE doctors SET user_id=NULL WHERE user_id=$1", [
          uid,
        ]);
      await db.query(
        "UPDATE users SET active=$1,role=$2,password_hash=$3,must_change_password=$4,page_access=$5 WHERE id=$6",
        [
          v.active ?? old.active,
          role,
          v.password ? hashPassword(v.password) : old.password_hash,
          v.password ? true : old.must_change_password,
          pageAccess,
          uid,
        ],
      );
      if (v.password || role !== old.role || v.active === false)
        await db.query("DELETE FROM sessions WHERE user_id=$1", [uid]);
      await audit(db, req.user, "update", "user", uid, {
        role,
        page_access: pageAccess,
      });
    });
    res.json({ ok: true });
  }),
);
R.get(
  "/admin/settings",
  roles("owner"),
  A(async (req, res) =>
    res.json((await query("SELECT * FROM clinic_settings WHERE id=1"))[0]),
  ),
);
R.patch(
  "/admin/settings",
  roles("owner"),
  A(async (req, res) => {
    const v = parse(
      z.object({
        name: text,
        tagline: z.string().max(200),
        address: z.string().max(1000),
        phone: z.string().max(30),
        email: z.union([z.string().email(), z.literal("")]),
        opening_hours: z.string().max(200),
        pharmacy_name: z.string().trim().max(200).optional(),
        pharmacy_gstin: z.string().trim().max(30).optional(),
        pharmacy_licence: z.string().trim().max(160).optional(),
        preview_mode: z.boolean(),
      }),
      req,
    );
    if (
      !v.preview_mode &&
      (
        await query(
          "SELECT id FROM doctors WHERE active=true AND is_demo=true LIMIT 1",
        )
      ).length
    )
      fail(
        409,
        "Replace or deactivate the sample doctor profiles before turning off preview mode.",
      );
    const [s] = await query(
      "UPDATE clinic_settings SET name=$1,tagline=$2,address=$3,phone=$4,email=$5,opening_hours=$6,preview_mode=$7,pharmacy_name=COALESCE($8,pharmacy_name),pharmacy_gstin=COALESCE($9,pharmacy_gstin),pharmacy_licence=COALESCE($10,pharmacy_licence),updated_at=now() WHERE id=1 RETURNING *",
      [
        v.name,
        v.tagline,
        v.address,
        v.phone,
        v.email,
        v.opening_hours,
        v.preview_mode,
        v.pharmacy_name,
        v.pharmacy_gstin,
        v.pharmacy_licence,
      ],
    );
    await audit({ query }, req.user, "update", "clinic_settings", 1);
    res.json(s);
  }),
);
const catalogs = {
  doctors: {
    table: "doctors",
    schema: z.object({
      name: text,
      user_id: id.nullable().optional(),
      department_id: id.nullable().optional(),
      qualification: text,
      registration_no: z.string().max(100).default(""),
      specialization: text,
      bio: note,
      experience_years: z.coerce.number().int().min(0).max(80),
      consultation_fee_paise: money,
      referred_by: z.string().max(200).default(""),
      active: z.boolean().default(true),
      is_demo: z.literal(false).default(false),
      image_url: z
        .union([
          z.literal(""),
          z
            .string()
            .url()
            .refine((v) => v.startsWith("https://")),
        ])
        .default(""),
      can_edit_fee: z.boolean().default(false),
    }),
  },
  departments: {
    table: "departments",
    schema: z.object({
      name: text,
      description: note,
      active: z.boolean().default(true),
    }),
  },
  items: {
    table: "inventory_items",
    schema: z.object({
      sku: text,
      barcode: z.string().trim().max(160).optional(),
      hsn_code: z.string().trim().max(80).optional(),
      manufacturer: z.string().trim().max(160).optional(),
      pack: z.string().trim().max(160).optional(),
      category: z.string().trim().max(160).optional(),
      rack: z.string().trim().max(100).optional(),
      mrp_paise: money.optional(),
      name: text,
      generic_name: z.string().max(200).default(""),
      image_url: z
        .union([
          z.literal(""),
          z
            .string()
            .url()
            .refine((v) => v.startsWith("https://")),
        ])
        .default(""),
      description: note,
      home_delivery: z.boolean().default(false),
      kind: z.enum(["medicine", "consumable"]),
      unit: text,
      prescription_required: z.boolean(),
      selling_price_paise: money,
      tax_bps: z.coerce.number().int().min(0).max(10000),
      reorder_level: z.coerce.number().int().min(0),
      active: z.boolean().default(true),
    }),
  },
  suppliers: {
    table: "suppliers",
    schema: z.object({
      name: text,
      phone: z.string().max(30).default(""),
      email: z.string().max(150).default(""),
      gstin: z.string().trim().max(30).default(""),
      owner_name: z.string().trim().max(160).optional(),
      contact_name: z.string().trim().max(160).optional(),
      licence_no: z.string().trim().max(160).optional(),
      credit_days: z.number().int().min(0).max(730).optional(),
      notes: z.string().max(2000).optional(),
      address: note,
    }),
  },
  referrers: {
    table: "referrers",
    schema: z.object({
      name: text,
      kind: z.enum(["doctor", "patient", "campaign", "other"]),
      phone: z.string().max(30).default(""),
      organization: z.string().max(200).default(""),
      active: z.boolean().default(true),
    }),
  },
  programs: {
    table: "care_programs",
    schema: z.object({
      name: text,
      description: note,
      category: text,
      active: z.boolean().default(true),
    }),
  },
};
R.use("/lab-inventory", labInventory);
R.use("/store-products", pharmacyStore);
async function catalogWrite(req, res) {
  // The owner catalogue shares the same validation and history safeguards as Laboratory.
  if (req.params.type === "tests") return writeLabTest(req, res);

  const def = catalogs[req.params.type];
  if (!def) fail(404, "Catalog not found.");
  const v = parse(def.schema, req);
  const recordId = req.params.id ? id.parse(req.params.id) : null;
  if (req.params.type === "doctors" && v.user_id) {
    const [u] = await query(
      "SELECT role FROM users WHERE id=$1 AND active=true",
      [v.user_id],
    );
    if (!u || !["doctor", "physio"].includes(u.role))
      fail(400, "Link an active doctor or physiotherapist user.");
  }
  if (req.params.type === "items") {
    if (
      v.mrp_paise &&
      v.selling_price_paise +
        Math.round((v.selling_price_paise * v.tax_bps) / 10000) >
        v.mrp_paise
    )
      fail(400, "Price including tax exceeds MRP.");
    if (
      (
        await query(
          "SELECT id FROM inventory_items WHERE id<>COALESCE($1,0) AND (lower(sku)=lower($2) OR lower(barcode)=lower($2) OR ($3<>'' AND lower(sku)=lower($3)))",
          [recordId, v.sku, v.barcode || ""],
        )
      ).length
    )
      fail(409, "This code or barcode is already in use.");
  }
  if (
    !(req.params.type === "items" && req.path.startsWith("/purchases/")) ||
    v.image_url ||
    req.body.image_data
  )
    await applyCatalogImage(req.params.type, def.table, v, req.body, recordId);
  const keys = Object.keys(v),
    values = Object.values(v);
  let rows;
  if (req.params.id) {
    values.push(recordId);
    rows = await query(
      `UPDATE ${def.table} SET ${keys.map((k, i) => `${k}=$${i + 1}`).join(",")} WHERE id=$${values.length} RETURNING *`,
      values,
    );
    if (!rows.length) fail(404, "Record not found.");
  } else
    rows = await query(
      `INSERT INTO ${def.table}(${keys.join(",")}) VALUES(${keys.map((_, i) => "$" + (i + 1)).join(",")}) RETURNING *`,
      values,
    );
  await audit(
    { query },
    req.user,
    req.params.id ? "update" : "create",
    req.params.type,
    rows[0].id,
  );
  res.status(req.params.id ? 200 : 201).json(rows[0]);
}
R.post(
  "/purchases/catalog/:type",
  roles("owner", "pharmacy", "inventory"),
  A(async (req, res) => {
    if (
      !canUsePage(req.user, "purchases", "write") ||
      !["items", "suppliers"].includes(req.params.type)
    )
      fail(403, "Purchase entry access required.");
    return catalogWrite(req, res);
  }),
);
R.post("/admin/catalog/:type", roles("owner"), A(catalogWrite));
R.put("/admin/catalog/:type/:id", roles("owner"), A(catalogWrite));
R.get(
  "/admin/export/:type",
  roles("owner"),
  A(async (req, res) => {
    const type = z
      .enum(["patients", "invoices", "stock", "payments", "referrals"])
      .parse(req.params.type);
    const sql = {
      patients:
        "SELECT patient_no,name,phone,date_of_birth,gender,category,created_at FROM patients ORDER BY id",
      invoices:
        "SELECT invoice_no,patient_id,kind,total_paise,paid_paise,balance_paise,created_at FROM invoice_balances ORDER BY id",
      stock:
        "SELECT sku,name,total_stock,sellable_stock,reserved_stock,available_stock,expired_stock,expiring_stock,reorder_level FROM pharmacy_availability ORDER BY name",
      payments:
        "SELECT id,invoice_id,amount_paise,kind,method,reference,created_at FROM payments ORDER BY id",
      referrals:
        "SELECT r.name,r.kind,p.patient_no,p.name AS patient_name FROM referrers r LEFT JOIN patients p ON p.referrer_id=r.id ORDER BY r.id",
    }[type];
    const rows = await query(sql);
    const keys = rows.length ? Object.keys(rows[0]) : [];
    const cell = (v) =>
      '"' +
      String(v ?? "")
        .replace(/^[=+@\-\t\r]/, "'\u0024&")
        .replace(/"/g, '""') +
      '"';
    const csv =
      "\uFEFF" +
      [
        keys.map(cell).join(","),
        ...rows.map((r) => keys.map((k) => cell(r[k])).join(",")),
      ].join("\r\n");
    await audit({ query }, req.user, "export", type, "", { rows: rows.length });
    res
      .set("Content-Type", "text/csv; charset=utf-8")
      .set("Content-Disposition", `attachment; filename="mahaveer-${type}.csv"`)
      .send(csv);
  }),
);
R.use((req, res) => res.status(404).json({ error: "API route not found." }));
app.use((err, req, res, next) => {
  if (err instanceof z.ZodError)
    return res.status(400).json({
      error: err.issues
        .map((e) => `${e.path.join(".")}: ${e.message}`)
        .join("; "),
    });
  if (err.code === "23505")
    return res.status(409).json({
      error:
        "This record already exists, or this slot or bill has already been used.",
    });
  if (err.code === "23503")
    return res.status(400).json({
      error: "The linked record was not found. Refresh and try again.",
    });
  if (err.code === "23514")
    return res.status(400).json({
      error: "This change would violate a data rule. Check the entered values.",
    });
  if (err.status) return res.status(err.status).json({ error: err.message });
  console.error(
    "API error",
    err.code || err.name,
    process.env.NODE_ENV === "production" ? "" : err.message,
  );
  res
    .status(500)
    .json({ error: "The request could not be completed. Please try again." });
});

export default app;
