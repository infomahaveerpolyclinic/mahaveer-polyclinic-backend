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
    fail(503, "CLOUDINARY_URL is invalid. Check the value in the backend environment variables.");
  }
}

async function uploadImage(config, buffer, format, publicId) {
  const form = new FormData();
  form.set("file", new Blob([buffer], { type: "image/" + format }), "catalog." + formats[format]);
  form.set("public_id", publicId);
  form.set("overwrite", "false");
  form.set("allowed_formats", formats[format]);
  const endpoint = `${config.apiOrigin}/v1_1/${config.cloudName}/image/upload`;
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { authorization: config.authorization },
    body: form,
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    return { status: response.status };
  }
  return { status: response.status, image: await response.json().catch(() => null) };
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
  const { status, image } = result;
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
    reason: image ? "unexpected_response" : "provider_rejection",
  });
  if ([401, 403, 404].includes(status))
    fail(502, "Cloudinary refused the upload. Check the backend's CLOUDINARY_URL and that the Cloudinary key can upload images.");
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
