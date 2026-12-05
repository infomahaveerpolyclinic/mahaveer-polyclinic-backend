# Mahaveer Polyclinic — Vercel / DigitalOcean release patch

This file accompanies a *patch-only* ZIP. Apply each path over the matching existing Git repository; keep every other original project file. **Do not upload the ZIP as a replacement repository.** No database credentials, tokens, or passwords are included.

## Current situation

The database already has 55 base tables, 3 views, and 5 recorded migrations (confirmed by the user in DBeaver). Do not run `create_tables.sql` again. The backend deployed before database configuration can throw a server startup exception (missing database, CA, authentication key or permitted origins). A GET on `/` now responds with API metadata; `/api/health` performs `SELECT 1` and only returns status `ok` after the DB works. Frontend `vercel.json` files now proxy same-origin `/api/*` to the backend, so browsers don't require unrelated third-party session cookies.

## Deploy order

1. **Rotate your DigitalOcean database password first.** The original value was exposed in a chat. Update your DBeaver connection and any existing backend secrets. Create a new random `AUTH_SECRET` also if it was previously reused/exposed.
2. In DigitalOcean Database > Overview > Connection Details, copy the **new** PostgreSQL connection URI for `defaultdb`. For Standard Edition, download the cluster's CA certificate.
3. Apply `backend/sql/006_staff_page_access.sql` before deploying the V6 backend. Update backend source; make sure Vercel project's **Root Directory** points to the `backend` directory **if** your Git repo has that directory wrapper. If repository root itself is already the backend contents, use `/` instead. Set Node.js 24 (or a current supported Node 22+ version). Framework auto-detected Express; no legacy `builds` configuration. Redeploy only after saving environment variables.
4. Check public backend `/` returns JSON API metadata. Check `/api/health` returns `{"status":"ok"}`. If `/` gives a function 500, inspect **Vercel > backend project > Logs > Runtime Logs** for the first startup exception. If only `/api/health` returns 500, investigate DB TLS, IP firewall, hostname, connection or permissions.
5. Apply each frontend patch and set `VITE_API_URL=/api` (or remove it to use the shipped `/api` default); rebuild/redeploy each. **Do not set `VITE_API_URL` to the direct backend `vercel.app` URL.** Open each frontend's own `/api/health` URL to verify its reverse proxy.
6. Check database initially has an owner login. If `SELECT COUNT(*) FROM users WHERE role='owner';` returns zero, run the original backend's `npm run bootstrap` **once** from a trusted local shell with `DATABASE_URL`, `DB_SSL=true`, certificate settings and `OWNER_NAME`, `OWNER_EMAIL`, `OWNER_PASSWORD` (12+ chars). Remove `OWNER_*` secrets afterwards; never put owner passwords in client `VITE_` variables. The deployment patch does not create an arbitrary owner/password.
7. Configure actual clinic data in owner/admin portal, add staff, doctor schedules, catalog, UPI settings and integrations; an empty schema alone has no staff, doctors or slots.
8. Test clinic workflows with authorized test accounts and a controlled non-production database before operating with real patient information or payments.

## Exact Vercel environment variables

Only add the following to **Mahaveer Backend** project (Production deployment environment):

| Name | Value / purpose |
|---|---|
| `NODE_ENV` | `production` (normally set by Vercel automatically) |
| `DATABASE_URL` | Latest PostgreSQL URI from DO, with the **rotated password**; encode special characters in the password |
| `DB_SSL` | `true` |
| `DB_CA_BASE64` | Single-line Base64 of DO PostgreSQL CA certificate for **Standard Edition**; use this instead of `DB_CA_PATH` on Vercel |
| `AUTH_SECRET` | Random cryptographic secret of 48+ characters; same for all API invocations |
| `APP_ORIGINS` | `https://www.mahaveerpolyclinic.com,https://mahaveerpolyclinic.com,https://mahaveer-polyclinic-staff.vercel.app,https://mahaveer-polyclinic-admin.vercel.app` |
| `PATIENT_URL` | `https://www.mahaveerpolyclinic.com` |
| `COOKIE_SECURE` | `true` |
| `COOKIE_SAMESITE` | `lax` |
| `TRUST_PROXY` | `true` for trusted Vercel reverse proxy access |
| `DB_POOL_MAX` | `2` — fewer connections per Vercel function instance; monitor PG limits |
| `CRON_SECRET` | Optional separate random 32+ character value for authenticated maintenance endpoint |
| `CLOUDINARY_URL` | Public catalog image upload credential in the format `cloudinary://API_KEY:API_SECRET@CLOUD_NAME` |

If using **DigitalOcean Advanced Edition** with a system-trusted CA, `DB_CA_BASE64` may be omitted. For **Standard Edition**, use your downloaded CA, not `rejectUnauthorized: false`.

To create a secret (Node installed locally):

```bash
node -e "console.log(require('node:crypto').randomBytes(48).toString('hex'))"
```

To encode DigitalOcean's downloaded CA on Windows PowerShell:

```powershell
[Convert]::ToBase64String([System.IO.File]::ReadAllBytes("C:\\path\\to\\ca-certificate.crt"))
```

Paste that Base64 output as `DB_CA_BASE64` into backend Vercel project only. Alternative: `DB_CA_CERT` as full PEM certificate including newlines. Do not put either in the frontend apps. Run `npm run check:env` **locally** with the environment values to validate formatting without connecting to production DB; it deliberately does not print sensitive values.

Only add this to **each of the three frontend Vercel projects** (Production, build-time):

| Project | Name | Value |
|---|---|---|
| Patient (`www.mahaveerpolyclinic.com`) | `VITE_API_URL` | `/api` |
| Staff (`mahaveer-polyclinic-staff.vercel.app`) | `VITE_API_URL` | `/api` |
| Admin (`mahaveer-polyclinic-admin.vercel.app`) | `VITE_API_URL` | `/api` |

All other backend-only secrets and database URLs **must not** go to frontends. Vite environment variables are sent to all visitors as part of browser JavaScript. For all three frontends: **Framework = Vite**, **Build Command = `npm run build`**, **Output Directory = `dist`**; set Root Directory to the correct existing source root. The build script regenerates security headers and Vercel rewrite configuration.

## Required network and background service decisions

- DO Trusted Sources: a database allowing only your laptop IP will not automatically accept Vercel. Vercel Functions normally use **dynamic outbound IPs**. For a tightly firewalled DB, use the Vercel Static IPs product (if eligible), or run your API+worker on DigitalOcean/VPC where database access can be explicitly allowlisted. Do **not** expose PostgreSQL to all IPs just to make a test pass. The patch cannot configure Vercel egress or DigitalOcean firewall on your behalf.
- On Vercel there is no permanent `npm run worker` process. An authenticated `GET /api/cron/maintenance` endpoint now exists, but **no recurring schedule is installed automatically**. Set `CRON_SECRET` on the backend and configure an approved scheduler that supplies `Authorization: Bearer <CRON_SECRET>`. Vercel Hobby cron permits once per day, which is **not** enough for the clinic's short-lived appointment reminders and near-real-time notification queue. A separate always-on worker running `npm run worker` is recommended for 30-second processing. Don't promise timely WhatsApp reminders without it.
- WhatsApp OTP does not work without the original backend integration variables (`WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_API_VERSION`, `WHATSAPP_APP_SECRET`, `WHATSAPP_VERIFY_TOKEN`, `WHATSAPP_TEMPLATES_JSON`) and approved templates. Razorpay integration is optional and requires `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET` **only on the backend** plus the signed webhook endpoint.
- The Vercel Function payload limit is 4.5 MB including JSON/Base64 overhead. Upload limits were reduced from 5 MB to **2 MB** in backend and three frontends to avoid a known 413 error. Larger medical documents require a direct upload/object-storage architecture and cannot be reliably uploaded by this JSON endpoint.
- Use a less-privileged database role (`database/runtime_grants.sql` describes permissions) rather than `doadmin` for continuous production use. Do not create it without understanding/granting permissions. Backups, audit access, patient privacy compliance and real delivery/payment verification are operational responsibilities outside these source patches.

## Health and acceptance checks

| Test | Expected |
|---|---|
| `GET https://mahaveer-polyclinic-backend.vercel.app/` | JSON with `service` and `health` fields (no DB required) |
| `GET https://mahaveer-polyclinic-backend.vercel.app/api/health` | `200 {"status":"ok",...}` **after** live DB setup |
| `GET https://www.mahaveerpolyclinic.com/api/health` | Same JSON through patient proxy |
| `GET https://mahaveer-polyclinic-staff.vercel.app/api/health` | Same JSON through staff proxy |
| `GET https://mahaveer-polyclinic-admin.vercel.app/api/health` | Same JSON through admin proxy |
| `SELECT COUNT(*) FROM users WHERE role='owner'` | `>=1` before expecting staff/owner login |
| `SELECT * FROM schema_migrations ORDER BY version` | Versions `001` to `006` |

After health passes, verify real login/logout/CSRF, role restrictions, patient registration/OTP (if WhatsApp configured), doctor/slot creation, duplicate-slot rejection, appointment/partial and full payment, report approval by two distinct reviewers, stock purchase, pharmacy sales, documents and CSV export. Settle paid test transactions safely. For any 500, inspect Vercel runtime logs and database connectivity; only public GETs were checked here, no live credentials were used.

## What was and was not tested in this patch

Static checks validate JavaScript syntax, source layout, security settings, matching rewrites, and generated frontend configuration. **A full dependency install and the original 27 backend integration tests could not execute in the current environment because npm registry packages were unavailable.** There is no access to your Vercel account settings, DigitalOcean Trusted Sources, new database password or live test users. A successful production build, secure DB connect, live payments, and complete 4-site behavior must be validated after you apply patches and the missing secrets/network access.
