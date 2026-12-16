Historical notes for schema 007. The current release needs schema 008. See START_HERE.txt.

# Staff POS backend update — 2026-12-07

## Compatible with Mahaveer_Staff_Portal_POS_UI_Updated.zip

- `GET /api/refreshments` remains available to the authorized receptionist POS and returns current active products, prices, stock, and image URLs.
- `POST /api/refreshments/sales` accepts the updated POS payload: `items: [{ id, quantity }]`, `method: 'cash' | 'upi'`, `reference`, a UUID `idempotency_key`, and `expected_total_paise`.
- Checkout is atomic: row-lock and validate stock, deduct quantities, create an invoice and line-item records, record payment (where total > 0), and register the sale request in one database transaction. On error, transaction changes roll back. The frontend should clear the active bill ONLY after HTTP 201 with an `id`.
- Product creation is now owner-only at `POST /api/ops/catalog/refreshments`. Updating products is already owner-only at `PUT /api/ops/catalog/refreshments/:id`. Receptionists must not manage inventory.
- Improved stock conflict messages identify the product and its remaining stock. UPI settlement reference is mandatory and trimmed; cash references may be blank.
- New integration coverage verifies UPI payment recording, price mismatch rollback, missing UPI reference, and insufficient-stock rollback; existing duplicate request and sales reporting tests remain.

## Migration / deployment

No new migrations are needed for this code update. Existing migration `sql/007_refreshment_sale_requests.sql` is required and should already be applied. Back up production data before deploying; run `npm ci`, `npm run migrate`, `npm test`, then deploy using your normal backend hosting process. Configure DATABASE_URL, AUTH_SECRET, APP_ORIGINS and other existing environment variables; do not put secrets in your deployment ZIP.

## Verification boundaries

Static `node --check` succeeded for changed JavaScript files. Full integration tests were NOT executed here because npm packages were missing in this environment (offline npm cache lacks dependencies). No production or staging DB was accessed; persistence has been validated by code review, not a live database readback. UPI method records an **already received** payment; it does NOT initiate or independently verify payment with a UPI gateway.
