import { cloudinaryConfig } from "../src/cloudinary-config.js";

const adminUrl = process.env.CLOUDINARY_ADMIN_URL;
const key = process.env.CLOUDINARY_TARGET_API_KEY?.trim();
const folder = process.env.CLOUDINARY_ASSET_FOLDER?.trim();

try {
  if (!adminUrl || !key || !folder || !/^\d+$/.test(key))
    throw new Error("Set CLOUDINARY_ADMIN_URL, CLOUDINARY_TARGET_API_KEY and CLOUDINARY_ASSET_FOLDER in this shell.");
  const admin = cloudinaryConfig(adminUrl);
  if (admin.apiKey === key)
    throw new Error("Use an administrator credential for the folder assignment and the app key as the target.");

  const base = `${admin.apiOrigin}/v1_1/${admin.cloudName}`;
  const headers = { authorization: admin.authorization };
  const request = { headers, redirect: "error" };
  const search = new URLSearchParams({ expression: `path=${folder}`, max_results: "10" });
  const response = await fetch(`${base}/folders/search?${search}`, {
    ...request, signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok)
    throw new Error(`Cloudinary folder lookup returned HTTP ${response.status}. Check the administrator credential.`);
  const { folders } = await response.json().catch(() => ({}));
  const targetFolder = folders?.find((row) => row.path === folder);
  if (!targetFolder?.external_id)
    throw new Error(`Create the root folder "${folder}" in Cloudinary Media Library first.`);

  const result = await fetch(`${base}/folder_operations/invite/${encodeURIComponent(targetFolder.external_id)}`, {
    ...request,
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    signal: AbortSignal.timeout(10_000),
    body: JSON.stringify({
      principal: { id: key, type: "apiKey" },
      operation: "add",
      roles: ["cld::role::folder::contributor"],
    }),
  });
  await result.body?.cancel().catch(() => {});
  if (!result.ok)
    throw new Error(`Cloudinary returned HTTP ${result.status} when assigning Contributor. Check the administrator credential and target key.`);
  console.log(`Contributor assigned to key ending ${key.slice(-4)} on ${admin.cloudName}/${folder}.`);
} catch (error) {
  console.error(error instanceof TypeError
    ? "Could not reach Cloudinary or read its response."
    : error.message === "invalid_asset_folder"
      ? "Use a single root folder name with letters, numbers, hyphens or underscores."
      : error.message === "invalid"
        ? "Check the format of the administrator Cloudinary URL."
        : error.message);
  process.exitCode = 1;
}
