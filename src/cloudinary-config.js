const defaultApi = "https://api.cloudinary.com";
const apiOrigins = new Set([
  defaultApi,
  "https://api-eu.cloudinary.com",
  "https://api-ap.cloudinary.com",
]);

export function cloudinaryConfig(value = process.env.CLOUDINARY_URL) {
  if (!value?.trim()) throw new Error("missing");
  try {
    const url = new URL(value.trim());
    const apiKey = decodeURIComponent(url.username);
    const apiSecret = decodeURIComponent(url.password);
    const apiOrigin = (url.searchParams.get("upload_prefix") || defaultApi).replace(/\/$/, "");
    if (
      url.protocol !== "cloudinary:" ||
      !/^[a-z0-9][a-z0-9_-]*$/i.test(url.hostname) ||
      url.port ||
      url.hash ||
      !apiKey ||
      !apiSecret ||
      /[\s:<>]/.test(apiKey) ||
      /[\s<>]/.test(apiSecret) ||
      !apiOrigins.has(apiOrigin)
    ) throw new Error("invalid");
    return {
      cloudName: url.hostname,
      apiOrigin,
      apiKey,
      apiSecret,
      authorization: "Basic " + Buffer.from(apiKey + ":" + apiSecret).toString("base64"),
    };
  } catch {
    throw new Error("invalid");
  }
}
