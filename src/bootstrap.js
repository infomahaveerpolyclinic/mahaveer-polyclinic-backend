import { query, close } from "./db.js";
import { hashPassword } from "./security.js";
const { OWNER_EMAIL, OWNER_PASSWORD, OWNER_NAME } = process.env;
if (!OWNER_EMAIL || !OWNER_PASSWORD || OWNER_PASSWORD.length < 12)
  throw new Error(
    "Set OWNER_EMAIL, OWNER_NAME and OWNER_PASSWORD (12+ characters) in your local environment.",
  );
if ((await query("SELECT id FROM users WHERE role='owner' LIMIT 1")).length)
  throw new Error(
    "An owner already exists. Use the owner portal to manage users.",
  );
await query(
  "INSERT INTO users(name,email,password_hash,role,must_change_password) VALUES($1,$2,$3,'owner',false)",
  [
    OWNER_NAME || "Clinic Owner",
    OWNER_EMAIL.toLowerCase(),
    hashPassword(OWNER_PASSWORD),
  ],
);
console.log("Owner created.");
await close();
