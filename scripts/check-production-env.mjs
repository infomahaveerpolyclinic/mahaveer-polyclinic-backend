import { readFileSync } from "node:fs";

const { env } = process;
const issues = [];
const warnings = [];
const required = ["DATABASE_URL", "AUTH_SECRET", "APP_ORIGINS", "PATIENT_URL"];
for (const key of required) if (!env[key]) issues.push(`${key} is missing`);
if (env.DB_SSL !== "true") issues.push("DB_SSL must be true");
if (env.COOKIE_SECURE !== "true") issues.push("COOKIE_SECURE must be true");
if (env.COOKIE_SAMESITE && env.COOKIE_SAMESITE !== "lax")
  issues.push("COOKIE_SAMESITE must be lax with the supplied same-origin frontend rewrites");
if (env.AUTH_SECRET && (env.AUTH_SECRET.length < 48 || env.AUTH_SECRET.includes("replace-")))
  issues.push("AUTH_SECRET must be a new random secret at least 48 characters long");
let origins = [];
if (env.APP_ORIGINS) {
  origins = env.APP_ORIGINS.split(",").map(v => v.trim());
  if (origins.some(v => !/^https:\/\/[^/]+$/.test(v)))
    issues.push("APP_ORIGINS must contain exact HTTPS origins without trailing slashes");
}
if (env.PATIENT_URL && !origins.includes(env.PATIENT_URL))
  issues.push("PATIENT_URL must be included in APP_ORIGINS");
if (env.DATABASE_URL) {
  try {
    const u = new URL(env.DATABASE_URL);
    if (!['postgres:', 'postgresql:'].includes(u.protocol)) issues.push('DATABASE_URL must be PostgreSQL');
    if (!u.hostname || !u.username || !u.password || !u.pathname || u.pathname === '/')
      issues.push('DATABASE_URL is missing host, username, password or database');
  } catch { issues.push("DATABASE_URL is not a valid URL; URL-encode special password characters"); }
}
if (env.DB_CA_BASE64) {
  try {
    const decoded = Buffer.from(env.DB_CA_BASE64.replace(/\s/g, ""), "base64").toString("utf8");
    if (!decoded.includes("-----BEGIN CERTIFICATE-----")) issues.push("DB_CA_BASE64 is not a PEM CA certificate");
  } catch { issues.push("DB_CA_BASE64 cannot be decoded"); }
} else if (env.DB_CA_CERT) {
  if (!env.DB_CA_CERT.includes("-----BEGIN CERTIFICATE-----")) issues.push("DB_CA_CERT is not a PEM CA certificate");
} else if (env.DB_CA_PATH) {
  try { readFileSync(env.DB_CA_PATH); } catch { issues.push("DB_CA_PATH cannot be read"); }
} else {
  warnings.push("No DB_CA_BASE64/DB_CA_CERT/DB_CA_PATH; DigitalOcean Standard Edition requires its CA for verified TLS");
}
if (!env.CRON_SECRET || env.CRON_SECRET.length < 32)
  warnings.push("No CRON_SECRET (32+ chars): /api/cron/maintenance will be disabled; no worker runs automatically on Vercel");
console.log(JSON.stringify({ valid: issues.length === 0, issues, warnings }, null, 2));
if (issues.length) process.exitCode = 1;
