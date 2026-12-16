import "dotenv/config";
import pg from "pg";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

pg.types.setTypeParser(20, (v) => Number(v));
pg.types.setTypeParser(1016, (v) =>
  v === "{}" ? [] : v.slice(1, -1).split(",").map(Number),
); // Flat arrays of catalog IDs.
// PostgreSQL DATE is a calendar value, never a UTC timestamp.
pg.types.setTypeParser(1082, (v) => v);
let pool, embedded;
function databaseCA() {
  if (process.env.DB_CA_BASE64) {
    const encoded = process.env.DB_CA_BASE64.replace(/\s/g, "");
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded))
      throw new Error("DB_CA_BASE64 is not valid Base64");
    const cert = Buffer.from(encoded, "base64").toString("utf8");
    if (!cert.includes("-----BEGIN CERTIFICATE-----"))
      throw new Error(
        "DB_CA_BASE64 must contain the DigitalOcean CA certificate",
      );
    return cert;
  }
  if (process.env.DB_CA_CERT) {
    const cert = process.env.DB_CA_CERT.replace(/\\n/g, "\n");
    if (!cert.includes("-----BEGIN CERTIFICATE-----"))
      throw new Error("DB_CA_CERT must contain a PEM certificate");
    return cert;
  }
  if (process.env.DB_CA_PATH)
    return readFileSync(process.env.DB_CA_PATH, "utf8");
  return undefined;
}
if (process.env.NODE_ENV === "production" && process.env.DB_SSL !== "true")
  throw new Error("Production database connections require DB_SSL=true");
if (process.env.DATABASE_URL) {
  const ca = process.env.DB_SSL === "true" ? databaseCA() : undefined;
  pool = new pg.Pool({
    connectionString: (() => {
      const u = new URL(process.env.DATABASE_URL);
      for (const k of ["sslmode", "sslcert", "sslkey", "sslrootcert"])
        u.searchParams.delete(k);
      return u.toString();
    })(),
    max: Number(
      process.env.DB_POOL_MAX ||
        (process.env.NODE_ENV === "production" ? 2 : 10),
    ),
    options: "-c timezone=Asia/Kolkata",
    ssl:
      process.env.DB_SSL === "true"
        ? {
            rejectUnauthorized: true,
            ...(ca ? { ca } : {}),
          }
        : false,
    connectionTimeoutMillis: 10000,
    idleTimeoutMillis: 30000,
    statement_timeout: 15000,
  });
} else {
  if (process.env.NODE_ENV === "production")
    throw new Error("DATABASE_URL is required in production");
  const path = process.env.PGLITE_PATH || "./data/clinic";
  if (path !== "memory://") mkdirSync(dirname(path), { recursive: true });
  const { PGlite } = await import("@electric-sql/pglite");
  embedded = new PGlite(path, { parsers: { 1082: (v) => v } });
}
if (embedded) await embedded.exec("SET timezone='Asia/Kolkata'");
export async function query(text, params = []) {
  const result = pool
    ? await pool.query(text, params)
    : await embedded.query(text, params);
  return result.rows;
}
export async function transaction(fn) {
  if (embedded)
    return embedded.transaction(async (tx) =>
      fn({ query: async (t, p = []) => (await tx.query(t, p)).rows }),
    );
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const result = await fn({
      query: async (t, p = []) => (await c.query(t, p)).rows,
    });
    await c.query("COMMIT");
    return result;
  } catch (e) {
    await c.query("ROLLBACK");
    throw e;
  } finally {
    c.release();
  }
}
export async function execute(sql) {
  if (pool) await pool.query(sql);
  else await embedded.exec(sql);
}
export async function close() {
  if (pool) await pool.end();
  else await embedded.close();
}
