import pages from "./staff-pages.json" with { type: "json" };
import { fail } from "./security.js";
import { z } from "./validation.js";

export const pageAccessSchema = z.record(
  z.enum(Object.keys(pages)),
  z.enum(["hidden", "read", "write", "read_write"]),
);

export function validatePageAccess(role, access) {
  for (const [page, mode] of Object.entries(access)) {
    const definition = pages[page];
    if (!definition?.roles.includes(role))
      fail(400, "That page is outside the selected staff role.");
    if (mode.includes("write") && !definition.writers.includes(role))
      fail(400, "That page does not support write access for this role.");
  }
}

export function canUsePage(user, page, action) {
  if (user.role === "owner") return true;
  const definition = pages[page];
  const roles = action === "write" ? definition?.writers : definition?.roles;
  if (!roles?.includes(user.role)) return false;
  const mode = user.page_access?.[page];
  return mode === undefined || mode === action || mode === "read_write";
}

export function requirePage(req, page, action) {
  if (req.user?.role !== "owner" && !canUsePage(req.user, page, action))
    fail(403, "Your account does not have access to this clinic action.");
}

// Map API resources to their workspace. Shared resources are listed on each
// relevant page; role checks and patient/allocation checks still run in handlers.
const reads = [
  [/^\/dashboard$/, "overview"],
  [/^\/queue$/, "queue"],
  [/^\/doctor\/crm$/, "crm"],
  [/^\/payment-submissions$/, "payment-review"],
  [/^\/pharmacy\/orders$/, "orders"],
  [/^\/purchases$/, "purchases"],
  [/^\/lab-orders\/[^/]+\/sample-events$/, "lab-exchange"],
  [/^\/refreshments$/, "refreshments"],
  [/^\/ops\/(analytics|expenses)$/, "insights"],
  [/^\/alerts(?:\/definitions)?$/, "alerts"],
  [/^\/appointments$/, "appointments"],
  [/^\/patients(?:\/[^/]+)?$/, "patients"],
  [/^\/slots$/, "doctors"],
  [/^\/encounters\/[^/]+$/, "appointments"],
  [/^\/lab-orders$/, "lab", "lab-exchange"],
  [/^\/prescriptions$/, "pharmacy"],
  [/^\/rehab$/, "rehab"],
  [/^\/inventory$/, "inventory"],
  [/^\/invoices(?:\/[^/]+)?$/, "billing"],
  [/^\/requests$/, "requests"],
  [/^\/admin\/analytics$/, "reports"],
];
const writes = [
  [/^\/queue\/[^/]+\/action$/, "queue"],
  [/^\/doctor\/crm$/, "crm"],
  [/^\/doctors\/[^/]+\/fee$/, "crm"],
  [/^\/referrals$/, "crm"],
  [/^\/payment-submissions\/[^/]+\/review$/, "payment-review"],
  [/^\/pharmacy\/orders\/[^/]+\/action$/, "orders"],
  [/^\/purchases$/, "purchases"],
  [/^\/purchases\/[^/]+\/payments$/, "purchases"],
  [/^\/lab-orders\/[^/]+\/(sample-events|report-document)$/, "lab-exchange"],
  [/^\/refreshments\/sales$/, "refreshments"],
  [/^\/ops\/catalog\/refreshments$/, "refreshments"],
  [/^\/ops\/expenses$/, "insights"],
  [/^\/alerts\/[^/]+\/read$/, "alerts"],
  [/^\/appointments(?:\/[^/]+)?$/, "appointments"],
  [/^\/patients(?:\/[^/]+)?$/, "patients"],
  [/^\/slots(?:\/[^/]+)?$/, "doctors"],
  [/^\/(encounters|prescriptions)$/, "appointments"],
  [/^\/lab-orders(?:\/[^/]+)?$/, "lab"],
  [/^\/pharmacy\/(sales|doctor-sale)$/, "pharmacy"],
  [/^\/rehab(?:\/[^/]+\/sessions)?$/, "rehab"],
  [/^\/inventory\/(receive|adjust)$/, "inventory"],
  [/^\/invoices(?:\/consultation|\/[^/]+\/payments)$/, "billing"],
  [/^\/requests\/[^/]+$/, "requests"],
];

export function staffPageAccess(req, res, next) {
  if (!Object.keys(req.user?.page_access || {}).length || req.user.role === "owner" ||
      req.user.role === "patient" || req.method === "OPTIONS") return next();
  const action = ["GET", "HEAD"].includes(req.method) ? "read" : "write";
  const match = (action === "read" ? reads : writes).find(([path]) =>
    path.test(req.path.replace(/\/$/, "").toLowerCase()),
  );
  if (match && !match.slice(1).some((page) => canUsePage(req.user, page, action)))
    return res.status(403).json({ error: "Your account does not have access to this clinic action." });
  next();
}

export function hasPageOverrides(user) {
  return user.role !== "owner" && Object.keys(user.page_access || {}).length > 0;
}
