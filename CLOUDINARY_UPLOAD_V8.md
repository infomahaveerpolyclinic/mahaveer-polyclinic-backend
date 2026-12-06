# Mahaveer Polyclinic Backend V8

This package contains the backend sources. Use the backend directory as the project root if the repository also contains the portals. If the Vercel project already uses the backend repository root, copy the contents of the backend directory to that root.

## Upload authentication and diagnostics

The V7 upload route returned the same browser error for upstream Cloudinary HTTP 401, 403 and 404. The provided account credentials passed a direct Cloudinary ping. The V7 Basic Auth request and the V8 signed upload request both reached Cloudinary's image validation using a deliberately invalid synthetic JPEG. Those validation requests created no asset. The screenshot shows a Ready Production deployment. The deployment that handled the original upload and its exact Cloudinary rejection remain unverified.

V8 retries an unclassified or authentication-related 401 with a signed Cloudinary upload. It preserves the same content-based asset ID and keeps overwrite disabled. Definitive unknown-key, inactive-cloud and IP restriction responses return the appropriate diagnostic without another request. Structured logs contain the provider HTTP status, a classified reason, API host, cloud name and the last four characters of the configured key when available. Credential material and raw provider error text stay outside the logs and browser responses.

## Deploy and verify

1. Apply these backend sources to the `mahaveer-polyclinic-backend` Vercel project. Keep `CLOUDINARY_URL` in its Production environment. V8 uses the V7 database schema, including the existing `007_refreshment_sale_requests.sql` migration.
2. Deploy the updated commit to Production. Check the deployment assigned to `mahaveer-polyclinic-backend.vercel.app` is Ready.
3. In an authorized staging setup, save a synthetic doctor photo from the Admin portal. Verify the image remains after reloading.
4. On failure, open the Backend Runtime Logs for that request and review `Catalog image upload`. Compare `cloudName` and `keyEnding` with the intended Cloudinary key. `unknown_api_key` or `invalid_credentials` points to the configured key or secret. `unknown_cloud` or `disabled_cloud` points to the product environment. `ip_restriction` points to Cloudinary's network access settings.

The local backend suite passed 57 tests, including signed retry, photo persistence, classified errors and protection of provider secrets. Live Vercel uploads remain unverified. Test fixtures use synthetic credentials and images.
