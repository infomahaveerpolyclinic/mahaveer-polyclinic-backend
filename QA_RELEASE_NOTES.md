# Mahaveer Polyclinic — QA remediation release

Historical release notes. See the package README and QA/V7_Regression.md for V7 deployment and validation.

Date: 05 December 2026. Based on the four supplied source ZIPs and the Phase 2 local QA reports.

## Implemented source changes

1. **Patient landing page / exploded scenes:** Removed the legacy 1150/1300 px fixed heights in diagnostics, pharmacy, physiotherapy and home collection sections. Sections follow their actual grid content, with responsive image sizing and reduced-motion support. This removes the unusually large empty band seen below the exploded medical images.
2. **Patient account transition (MP-QA-001):** Data returned from Profile is no longer reused as an Appointments/Orders/Bills list during client-side transitions. Fetches are scoped to both the route and version, stale responses are ignored, invalid list/object shapes are reported inside the account instead of calling `.map()` on them, and older requests are aborted on route change. Added a defensive profile guard.
3. **Partial refund (MP-QA-007):** `recordPayment` no longer silently cancels the appointment and queue token when a refund is recorded. Cancellation remains an explicit appointment action. If a refund leaves an invoice balance due, payment must be settled before check-in. Owner and Staff refund forms now disclose the ledger/booking impact; patient appointment cards show a balance warning when a token has outstanding dues. Cancelled appointment refund/void workflow is preserved.
4. **Public QA fixtures (MP-QA-002):** Guest catalogue, test catalogue, and slot endpoints hide `is_demo` and `QA` clinicians/tests. Authenticated synthetic QA patients with `@mahaveer.test` emails may still view and book their test fixtures, so safe QA can continue; guests cannot book a test clinician even by guessing the slot ID. Sign-in and sign-out refresh catalogue visibility. The public medicine list excludes explicitly QA-named medicines.
5. **WhatsApp-off registration guidance (MP-QA-005):** Public catalog returns a boolean readiness indicator (no secrets). When WhatsApp credentials or auth_otp template are missing, the registration/reset screen shows a reception-assisted path and disables the unavailable OTP action rather than inviting a doomed submission.
6. **Admin navigation overlap:** Owner `Overview` now opens the daily operational Dashboard instead of duplicating `Clinic performance`/Insights. This is also harmonized in the staff source.
7. **Restore static web assets:** The newly uploaded source ZIPs omitted `public/`. Site images, logo and favicon were restored from the user's earlier full project archives. Existing font binaries are not included; retain the original `public/fonts` directory in your deployment repository to preserve the original typography. CSS fallback fonts are available.
8. **Regression tests:** Two backend tests added, covering refund-preserved appointment/token and QA records hidden from anonymous catalog results.

## Verification actually performed

- Parsed all 25 frontend JSX files with the TypeScript JSX syntax parser: no syntax errors.
- Node syntax checking for backend source and test JS files: passed.
- Full npm dependency installation timed out in the working environment; `npm run build` and `npm test` could NOT be completed here. **The fixes are source-level and require local CI / staging validation before deployment.**
- No production DB credentials used, no cloud deployments modified, and no remote payments/messages sent.

## How to validate/deploy safely

1. Back up all four currently deployed repositories and confirm Node >=22.12 for Vite 8; do not overwrite your existing `.env` variables.
2. Use a PostgreSQL staging/QA clone rather than the live DigitalOcean database for write tests.
3. Backend: `npm ci && npm test` (integration tests use isolated PGlite). Then `npm run check:env` with the correct deployment environment variables; deploy backend **first**.
4. Patient/Admin/Staff: `npm ci && npm run build` in each source project, then deploy the successful outputs. Use your existing Vercel project env and API proxy/URL configuration. Retain already-owned font assets in `public/fonts` if desired.
5. Regression test: profile -> appointments -> lab reports -> bills -> orders -> profile; verify no crash on slow/fast navigation and after sign-out. Check desktop and mobile views, all four exploded chapters.
6. Verify staging `₹500 paid -> ₹50 refund` preserves confirmed booking/token, shows ₹50 outstanding, requires payment before check-in, then `₹50` settlement avoids duplicate tokens. Also test a separately cancelled paid appointment followed by a refund and correct voiding.
7. As guest, verify no QA clinicians/lab tests; as signed-in QA patient, verify test fixtures remain accessible; after logout they disappear. Test guest guessed QA slot ID is rejected.
8. Verify owner Overview vs Clinic performance open distinct dashboards; test refund warning in both Admin and Staff billing screens.
9. Supply the clinic's **verified** address, phone and opening hours in Owner settings. Nothing was fabricated in this patch.

## Important unresolved issues / release gates

- Shared `test` password on publicly accessible QA accounts is a **high security risk**. Disable/rotate these identities and use isolated staging/strong unique credentials before production release. This patch intentionally does NOT change existing credentials or database rows without approval.
- Meta WhatsApp Cloud API account, approved OTP template and messaging integration are still needed for real signup/reset and notifications.
- Razorpay sandbox/captured payment, actual provider webhook, live WhatsApp delivery and external integrations are not validated.
- Actual PostgreSQL persistence and full live Vercel functional testing have not been run against the user's deployment.
- Public clinic contact details and opening hours were not supplied/verified and were not invented.
- No unrelated data deletion or schema changes were performed. A new database migration is not required by these changes.

## Troubleshooting

- Frontend page displays no illustration/logo: ensure `public/images/*.png`, `public/logo.svg`, `public/favicon.svg` are kept in each corresponding source project and that your Vercel root directory points to that source project.
- Typography differs after a clean deployment: restore the project's existing, appropriately licensed `/public/fonts` from your repository. Font binaries are intentionally not redistributed in the ZIPs.
- Backend health is OK but sign-in fails: confirm Vercel origin allowlist, cookie security/SameSite, API proxy URLs, backend env and migrated schema.
- Test user cannot see QA booking slots: log in as the synthetic patient `test.patient1@mahaveer.test` in the staging site; guest or real patient catalog intentionally hides QA doctors.
