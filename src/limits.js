import { query } from "./db.js";
import { createHash } from "node:crypto";
export async function consumeLimit(key, limit = 600, minutes = 15) {
  const hashed = createHash("sha256").update(key).digest("hex");
  const [row] = await query(
    "INSERT INTO api_rate_buckets(key,hits,expires_at) VALUES($1,1,now()+($2::integer*interval '1 minute')) ON CONFLICT(key) DO UPDATE SET hits=CASE WHEN api_rate_buckets.expires_at<now() THEN 1 ELSE api_rate_buckets.hits+1 END,expires_at=CASE WHEN api_rate_buckets.expires_at<now() THEN now()+($2::integer*interval '1 minute') ELSE api_rate_buckets.expires_at END RETURNING hits",
    [hashed, minutes],
  );
  return Number(row.hits) <= limit;
}
export async function apiLimit(req, res, next) {
  try {
    if (!(await consumeLimit("api:" + req.ip, 1200, 15)))
      return res
        .status(429)
        .json({ error: "Too many requests. Please wait before retrying." });
    if (
      req.path === "/auth/login" &&
      req.method === "POST" &&
      !(await consumeLimit(
        "login:" + String(req.body?.email || "").toLowerCase(),
        30,
        15,
      ))
    )
      return res
        .status(429)
        .json({ error: "Too many sign-in attempts. Please try again later." });
    next();
  } catch (e) {
    next(e);
  }
}
