# V9 Cloudinary catalog folder setup

A direct synthetic JPEG upload to the Cloudinary Test environment returned HTTP 403 with `missing permissions (actions=["create"])`. Authentication succeeded in a separate read-only test. No asset was created by the failed upload. Cloudinary reports dynamic folder mode. In dynamic mode, an upload without `asset_folder` lands in the root asset repository even when its public ID contains slashes.

## Use the existing app key with folder-scoped uploads

1. In Cloudinary, select the `skuaqt0x` product environment. In **Media Library → Folders**, create a root folder named `mahaveer-catalog`.
2. In **Settings → API Keys**, find the app key ending in `6479`. Open **⋯ → View Access** to inspect its role. Use **⋯ → Assign Roles** to give the app key **Media Library User** access if required. Upload access comes from the folder grant below.
3. An administrator runs the following PowerShell commands in the extracted `backend` directory. The admin URL is the Cloudinary environment URL for a separate key authorized to manage folder permissions in the same product environment. The prompt keeps it out of shell command history. Enter the existing app key's numeric API key at the second prompt.

```powershell
$credential = Read-Host 'Cloudinary admin environment URL' -AsSecureString
$env:CLOUDINARY_ADMIN_URL = [System.Net.NetworkCredential]::new('', $credential).Password
$env:CLOUDINARY_TARGET_API_KEY = Read-Host 'Existing app API key number ending in 6479'
$env:CLOUDINARY_ASSET_FOLDER = 'mahaveer-catalog'
try { npm run cloudinary:grant-upload }
finally { Remove-Item Env:CLOUDINARY_ADMIN_URL -ErrorAction SilentlyContinue }
```

The command looks up only the exact folder name, then grants the target key Contributor on that folder through the Cloudinary Admin API. The administrator credential belongs in the local shell. The app uses its existing restricted Cloudinary key.

4. Apply the V9 backend sources to `mahaveer-polyclinic-backend`. In Vercel Backend Production, set `CLOUDINARY_ASSET_FOLDER` to `mahaveer-catalog` and keep the app's existing `CLOUDINARY_URL`. Deploy the Backend to Production. V9 uses the existing V7 schema and existing Admin, Staff and Patient portals.
5. In an authorized staging workflow, upload a synthetic catalog photo and reload the record. The V9 upload sets the asset folder for both Basic Auth and the signed retry. It preserves the current content-based public ID format.

## Verification

The local backend suite passed 58 tests. The permission script was validated with mocked Cloudinary responses, including the folder lookup and exact Contributor grant. The real folder grant and post-deploy upload require the Cloudinary account administrator.

References

- [Cloudinary folder roles](https://cloudinary.com/documentation/permissions_system_roles_policies#folder_roles)
- [Cloudinary folder-role API](https://cloudinary.com/documentation/admin_api#assign_folder_roles)
- [Cloudinary upload parameters](https://cloudinary.com/documentation/image_upload_api_reference#optional_parameters)
