import "dotenv/config";
import { cloudinaryConfig } from "../src/cloudinary-config.js";

try {
  const config = cloudinaryConfig();
  const response = await fetch(`${config.apiOrigin}/v1_1/${config.cloudName}/ping`, {
    headers: { authorization: config.authorization },
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  await response.body?.cancel().catch(() => {});
  if (response.ok) {
    console.log("Cloudinary credential check passed. Verify an actual catalog upload in staging.");
  } else {
    console.error(`Cloudinary credential check returned HTTP ${response.status}. Check the product environment, key and its permissions.`);
    process.exitCode = 1;
  }
} catch (error) {
  const configError = ["invalid", "missing"].includes(error.message);
  console.error(configError
    ? "Set a valid CLOUDINARY_URL in the backend environment."
    : "Cannot reach the Cloudinary API. Check network access and the product region.");
  process.exitCode = 1;
}
