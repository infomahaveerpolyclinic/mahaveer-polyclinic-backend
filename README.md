# Catalog visibility update

See READ_FIRST.txt in the release folder. This build uses version 008. The demo is read directly from the installed mahaveer_demo_008 schema. No migration is required for installations on 008.

# Mahaveer Polyclinic — schema 008

Use START_HERE.txt in the release folder for deployment, permissions and operating instructions. Older QA and POS notes describe previous versions.

Patient, staff and owner portals use one API and PostgreSQL database. This update extends the supplied projects and uses the supplied logo, converted to SVG. Operational tables start empty: no sample patients, doctors, medicines, revenue, testimonials or staff passwords are seeded.

## Local setup

Use Node.js 24 and npm. In the backend folder:

```sh
cp .env.example .env
npm ci
npm run migrate
```

Set `OWNER_NAME`, `OWNER_EMAIL` and a unique `OWNER_PASSWORD` of at least 12 characters in the backend `.env`. Then run:

```sh
npm run bootstrap
npm run dev
```

Remove the bootstrap values after the owner is created. With `DATABASE_URL` empty, development uses an empty, local PGlite database. Do not run the separate worker against that local file while the API is running: use PostgreSQL for API + worker testing and deployment. Production refuses the embedded fallback.

In each website folder, run `npm ci`, copy `.env.example` to `.env`, and run `npm run dev`. Patient: port 5173; staff: 5174; admin: 5175. All three proxy `/api` to port 4000. Open the admin portal, sign in with your own owner account, and enter real clinic settings, staff, doctors and slots, tests, inventory items/suppliers, refreshments and partner laboratories.

Run `npm test` in the backend for the integration checks. They create temporary in-memory fixtures only, independently of your database. The build command in each website is `npm run build`.

## Catalog image uploads

Set `CLOUDINARY_URL` on the API server as `cloudinary://API_KEY:API_SECRET@CLOUD_NAME`. The Admin portal can upload refreshment, doctor, lab test, and medicine images when saving the record. JPG, PNG, and WebP are supported up to 3 MB. The API stores the optimized HTTPS URL in the existing field. The private document store handles patient files separately.

## Deployment

The release includes a versioned SQL directory in the backend, an existing-database upgrade, a fresh-install script and read-only verification queries. The supplied schema 005 can be upgraded using Upgrade_Mahaveer_006_008.sql. Read START_HERE.txt first.

Production still requires your database credentials and CA certificate, domains, real clinic information, WhatsApp credentials/approved templates and either UPI settings or optional Razorpay credentials. Online patient registration requires working WhatsApp OTP delivery. Reception can register patients while that integration is pending.
