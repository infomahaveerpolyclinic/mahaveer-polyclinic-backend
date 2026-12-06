import { createHash } from "node:crypto";
import { v2 as cloudinary } from "cloudinary";
import { fail } from "./security.js";
import { query } from "./db.js";
import { cloudinaryConfig } from "./cloudinary-config.js";

const maximumBytes = 3 * 1024 * 1024;
const catalogTypes = new Set(["refreshments", "doctors", "tests", "items"]);
const formats = { jpeg: "jpg", png: "png", webp: "webp" };

function uploadConfig() {
  try {
    return cloudinaryConfig();
  } catch (error) {
    console.warn("Catalog image upload", { reason: "config_" + error.message });
    if (error.message === "missing")
      fail(503, "Image upload is not configured. Add CLOUDINARY_URL on the backend or use an HTTPS image URL.");
    if (error.message === "invalid_asset_folder")
      fail(503, "CLOUDINARY_ASSET_FOLDER must be a single Cloudinary folder name.");
    fail(503, "CLOUDINARY_URL is invalid. Check the value in the backend environment variables.");
  }
}

async function readUploadResponse(response) {
  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    const message = [response.headers.get("x-cld-error"), payload?.error?.message]
      .filter((part) => typeof part === "string")
      .join(" ");
    // Only classified values may leave this function. Provider errors can echo credential details.
    let reason = "provider_rejection";
    if (/unknown api[ _-]?key|invalid api[ _-]?key|api[ _-]?key not found/i.test(message))
      reason = "unknown_api_key";
    else if (/cloud[ _-]?name.*disabled|cloud.*not active/i.test(message))
      reason = "disabled_cloud";
    else if (/cloud[ _-]?name.*not found|unknown cloud|invalid cloud[ _-]?name/i.test(message))
      reason = "unknown_cloud";
    else if (/invalid signature|invalid api[ _-]?secret|invalid credentials/i.test(message))
      reason = "invalid_credentials";
    else if (/ip address|ip restriction|ip allowlist|ip whitelist/i.test(message))
      reason = "ip_restriction";
    else if (response.status === 403 && /missing permissions[^\n]*\bcreate\b/i.test(message))
      reason = "missing_upload_permission";
    else if (/must supply api[ _-]?key|missing.*api[ _-]?key|authorization required/i.test(message))
      reason = "missing_authentication";
    return { status: response.status, reason };
  }
  return { status: response.status, image: payload, reason: "unexpected_response" };
}

async function uploadImage(config, buffer, format, publicId) {
  const form = new FormData();
  form.set("file", new Blob([buffer], { type: "image/" + format }), "catalog." + formats[format]);
  const parameters = { public_id: publicId, overwrite: "false", allowed_formats: formats[format] };
  if (config.assetFolder) parameters.asset_folder = config.assetFolder;
  for (const [name, value] of Object.entries(parameters)) form.set(name, value);
  const endpoint = `${config.apiOrigin}/v1_1/${config.cloudName}/image/upload`;
  const request = {
    method: "POST",
    body: form,
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  };
  const basic = await readUploadResponse(await fetch(endpoint, {
    ...request,
    headers: { authorization: config.authorization },
  }));
  if (
    basic.status !== 401 ||
    ["unknown_api_key", "disabled_cloud", "unknown_cloud", "ip_restriction"].includes(basic.reason)
  ) return basic;

  // A signed retry can authenticate even when a proxy drops Basic Auth.
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = cloudinary.utils.api_sign_request(
    { ...parameters, timestamp },
    config.apiSecret,
  );
  form.set("timestamp", String(timestamp));
  form.set("api_key", config.apiKey);
  form.set("signature", signature);
  const signed = await readUploadResponse(await fetch(endpoint, request));
  return { ...signed, basicStatus: basic.status, basicReason: basic.reason };
}

function matchesFormat(buffer, format) {
  switch (format) {
    case "jpeg":
      return buffer.length > 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
    case "png":
      return buffer.length > 8 && buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    case "webp":
      return buffer.length >= 16 && buffer.toString("ascii", 0, 4) === "RIFF" &&
        buffer.toString("ascii", 8, 12) === "WEBP";
    default:
      return false;
  }
}

export async function catalogImageUrl(type, currentUrl, imageData) {
  if (imageData === undefined) return currentUrl;
  if (!catalogTypes.has(type)) fail(400, "This catalog does not accept an image.");
  if (typeof imageData !== "string") fail(400, "Choose a JPG, PNG or WebP image.");
  if (imageData.length > Math.ceil(maximumBytes / 3) * 4 + 32) fail(413, "Choose an image up to 3 MB.");

  const match = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(imageData);
  if (!match) fail(400, "Choose a JPG, PNG or WebP image.");
  const [, format, encoded] = match;
  const buffer = Buffer.from(encoded, "base64");
  if (buffer.length > maximumBytes) fail(413, "Choose an image up to 3 MB.");
  if (buffer.toString("base64") !== encoded || !matchesFormat(buffer, format))
    fail(400, "The image does not match its file type. Choose a valid JPG, PNG or WebP image.");

  const config = uploadConfig();
  // A repeat submission of the same image reuses its asset without overwriting.
  const digest = createHash("sha256").update(buffer).digest("hex");
  const publicId = `mahaveer/catalog/${type}/${digest}`;
  let result;
  try {
    result = await uploadImage(config, buffer, format, publicId);
  } catch (error) {
    const timeout = error.name === "TimeoutError";
    console.warn("Catalog image upload", { type, reason: timeout ? "timeout" : "connection" });
    fail(502, "Could not reach Cloudinary. Try again or use an HTTPS image URL.");
  }
  const { status, image, reason, basicStatus, basicReason } = result;
  // Existing content-addressed assets can be reused without requiring a new version.
  const reportedFormat = image?.format === "jpeg" ? "jpg" : image?.format;
  const deliveryFormat = reportedFormat ?? (image?.existing === true ? formats[format] : undefined);
  const version = Number(image?.version);
  const hasVersion = Number.isSafeInteger(version) && version > 0;
  if (
    image?.public_id === publicId &&
    deliveryFormat === formats[format] &&
    (!image.resource_type || image.resource_type === "image") &&
    (!image.type || image.type === "upload") &&
    (hasVersion || image.existing === true)
  ) {
    return cloudinary.url(image.public_id, {
      cloud_name: config.cloudName,
      secure: true,
      urlAnalytics: false,
      version: hasVersion ? version : undefined,
      format: deliveryFormat,
      crop: "limit",
      width: 1200,
      height: 1200,
      quality: "auto",
      fetch_format: "auto",
    });
  }
  console.warn("Catalog image upload", {
    type,
    providerStatus: status,
    reason,
    cloudName: config.cloudName,
    apiHost: new URL(config.apiOrigin).hostname,
    assetFolder: config.assetFolder || "(root)",
    keyEnding: config.apiKey.length >= 8 ? config.apiKey.slice(-4) : undefined,
    basicStatus,
    basicReason,
  });
  if (reason === "unknown_api_key" || reason === "invalid_credentials")
    fail(502, `Cloudinary rejected the credentials (HTTP ${status}). Check the key and secret in the Backend Production CLOUDINARY_URL.`);
  if (reason === "unknown_cloud" || reason === "disabled_cloud")
    fail(502, `Cloudinary could not use the product environment (HTTP ${status}). Check the cloud name and account status.`);
  if (reason === "ip_restriction")
    fail(502, `Cloudinary rejected the backend network (HTTP ${status}). Check the Cloudinary IP access settings.`);
  if (reason === "missing_upload_permission")
    fail(502, `Cloudinary key lacks Create permission in ${config.assetFolder || "the root asset folder"} (HTTP 403). Grant upload access to the catalog folder.`);
  if ([401, 403, 404].includes(status))
    fail(502, `Cloudinary refused the upload (HTTP ${status}). Check the Backend Production CLOUDINARY_URL and image upload permission.`);
  if (status === 400 || status === 413)
    fail(400, "Cloudinary rejected the image. Choose a valid JPG, PNG or WebP image up to 3 MB.");
  if ([420, 429].includes(status))
    fail(503, "Cloudinary is limiting uploads. Wait and try again, or use an HTTPS image URL.");
  fail(502, "Cloudinary could not complete the upload. Try again or use an HTTPS image URL.");
}

export async function applyCatalogImage(type, table, record, input, recordId) {
  if (!catalogTypes.has(type)) {
    if (input.image_data !== undefined) fail(400, "This catalog does not accept an image.");
    return;
  }
  const required = type === "refreshments" || type === "tests" ||
    (type === "items" && record.kind === "medicine");
  let existing;
  if (recordId && (required || input.image_url === undefined || input.image_data !== undefined)) {
    [existing] = await query(`SELECT image_url FROM ${table} WHERE id=$1`, [recordId]);
    if (!existing) fail(404, "Record not found.");
  }
  if (input.image_url === undefined && existing) record.image_url = existing.image_url;
  record.image_url = await catalogImageUrl(type, record.image_url, input.image_data);
  if (required && (!recordId || existing?.image_url) && !record.image_url)
    fail(400, "Add an image before saving this catalog record.");
}
