import { auditEvent } from "./events.js";
import {
  randomBytes,
  scryptSync,
  timingSafeEqual,
  createHash,
  createHmac,
} from "node:crypto";
import { query } from "./db.js";
export const secret =
  process.env.AUTH_SECRET ||
  (process.env.NODE_ENV === "production"
    ? ""
    : randomBytes(48).toString("hex"));
if (
  process.env.NODE_ENV === "production" &&
  (secret.length < 48 || secret.includes("replace-"))
)
  throw new Error("Set a unique AUTH_SECRET of at least 48 characters");
export const hash = (v) => createHash("sha256").update(v).digest("hex");
export const token = () => randomBytes(32).toString("hex");
export const csrfFor = (t) =>
  createHmac("sha256", secret).update(t).digest("hex");
export function hashPassword(p) {
  const salt = randomBytes(16).toString("hex");
  return salt + ":" + scryptSync(p, salt, 64).toString("hex");
}
export function verifyPassword(p, h) {
  try {
    const [s, k] = h.split(":");
    return timingSafeEqual(scryptSync(p, s, 64), Buffer.from(k, "hex"));
  } catch {
    return false;
  }
}
export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
export const fail = (status, message) => {
  throw new HttpError(status, message);
};
export const asyncRoute = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);
export const roles =
  (...allowed) =>
  (req, res, next) => {
    if (!req.user) return next(new HttpError(401, "Please sign in."));
    if (!allowed.includes(req.user.role))
      return next(new HttpError(403, "Your role cannot access this action."));
    next();
  };
export const operations = [
  "owner",
  "receptionist",
  "doctor",
  "physio",
  "lab",
  "lab_manager",
  "pharmacy",
  "inventory",
  "accountant",
];
export async function authenticate(req, res, next) {
  try {
    const t = req.cookies.mpc_session;
    if (t) {
      const [u] = await query(
        `SELECT u.id,u.name,u.email,u.role,u.must_change_password,u.last_login_at,u.page_access,(SELECT p.id FROM patients p WHERE p.user_id=u.id) AS patient_id FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.expires_at>now() AND u.active=true`,
        [hash(t)],
      );
      if (u) {
        req.user = u;
        req.csrf = csrfFor(t);
      }
    }
    if (
      req.user &&
      !["GET", "HEAD", "OPTIONS"].includes(req.method) &&
      !["/auth/login", "/patient/auth/login", "/patient/auth/register", "/patient/auth/reset", "/patient/auth/otp", "/public/appointments", "/public/requests"].includes(
        req.path,
      )
    ) {
      const sent = String(req.headers["x-csrf-token"] || "");
      if (
        sent.length !== req.csrf.length ||
        !timingSafeEqual(Buffer.from(sent), Buffer.from(req.csrf))
      )
        return next(
          new HttpError(403, "Your session needs refreshing. Please reload."),
        );
    }
    if (req.user?.must_change_password && !req.path.startsWith("/auth/") && !req.path.startsWith("/patient/auth/"))
      return next(
        new HttpError(403, "Change your temporary password before continuing."),
      );
    next();
  } catch (e) {
    next(e);
  }
}
export async function audit(db, user, action, type, id = "", meta = {}) {
  await db.query(
    "INSERT INTO audit_logs(actor_id,action,entity_type,entity_id,metadata) VALUES($1,$2,$3,$4,$5)",
    [user?.id || null, action, type, String(id), JSON.stringify(meta)],
  );
  await auditEvent(db, user, action, type, id);
}
export async function doctorId(user, db = { query }) {
  const [d] = await db.query(
    "SELECT id FROM doctors WHERE user_id=$1 AND active=true",
    [user.id],
  );
  return d?.id;
}
export async function canAccessPatient(user, id, db = { query }) {
  if (["owner", "receptionist", "accountant"].includes(user.role)) return true;
  if (["doctor", "physio"].includes(user.role)) {
    const d = await doctorId(user, db);
    if (!d) return false;
    const rows = await db.query(
      `SELECT 1 FROM appointments a JOIN doctor_slots s ON s.id=a.slot_id WHERE a.patient_id=$1 AND s.doctor_id=$2 UNION SELECT 1 FROM rehab_plans WHERE patient_id=$1 AND doctor_id=$2 LIMIT 1`,
      [id, d],
    );
    return !!rows.length;
  }
  if (["lab", "lab_manager"].includes(user.role))
    return !!(
      await db.query("SELECT 1 FROM lab_orders WHERE patient_id=$1 LIMIT 1", [
        id,
      ])
    ).length;
  if (user.role === "pharmacy") return true;
  return false;
}
export function cookieOptions({ clearing = false } = {}) {
  if (!["lax", "strict", "none"].includes(process.env.COOKIE_SAMESITE || "lax"))
    throw new Error("Invalid COOKIE_SAMESITE");
  if (
    process.env.COOKIE_SAMESITE === "none" &&
    process.env.COOKIE_SECURE !== "true" &&
    process.env.NODE_ENV !== "production"
  )
    throw new Error("SameSite=None requires secure cookies");
  return {
    httpOnly: true,
    secure:
      process.env.COOKIE_SECURE === "true" ||
      process.env.NODE_ENV === "production",
    sameSite: process.env.COOKIE_SAMESITE || "lax",
    path: "/api",
    ...(clearing ? {} : { maxAge: 8 * 60 * 60 * 1000 }),
  };
}
