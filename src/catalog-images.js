import { createHash } from "node:crypto";
import { v2 as cloudinary } from "cloudinary";
import { fail } from "./security.js";
import { query } from "./db.js";

const maximumBytes = 3 * 1024 * 1024;
const catalogTypes = new Set(["refreshments", "doctors", "tests", "items"]);
const formats = { jpeg: "jpg", png: "png", webp: "webp" };

function configureCloudinary() {
  const setting = process.env.CLOUDINARY_URL?.trim();
  if (!setting) fail(503, "Image upload is not configured. Add CLOUDINARY_URL on the backend or use an HTTPS image URL.");

  let credentials;
  try {
    const url = new URL(setting);
    if (url.protocol !== "cloudinary:" || !url.username || !url.password || !/^[a-z0-9][a-z0-9_-]*$/i.test(url.hostname))
      throw new Error("Incorrect Cloudinary URL");
    credentials = {
      cloud_name: url.hostname,
      api_key: decodeURIComponent(url.username),
      api_secret: decodeURIComponent(url.password),
    };
  } catch {
    fail(503, "Image upload configuration is invalid. Check CLOUDINARY_URL on the backend.");
  }
  cloudinary.config({ ...credentials, secure: true, urlAnalytics: false });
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

  configureCloudinary();
  // A repeat submission of the same image reuses its asset without overwriting.
  const digest = createHash("sha256").update(buffer).digest("hex");
  const publicId = `mahaveer/catalog/${type}/${digest}`;
  try {
    const image = await cloudinary.uploader.upload(imageData, {
      resource_type: "image",
      allowed_formats: [formats[format]],
      public_id: publicId,
      overwrite: false,
      timeout: 20_000,
    });
    if (image.public_id !== publicId || !image.version || !Object.values(formats).includes(image.format))
      throw new Error("Upload response missing image information");
    return cloudinary.url(image.public_id, {
      version: image.version,
      format: image.format,
      crop: "limit",
      width: 1200,
      height: 1200,
      quality: "auto",
      fetch_format: "auto",
    });
  } catch {
    fail(502, "The image could not be uploaded. Try again or use an HTTPS image URL.");
  }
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
