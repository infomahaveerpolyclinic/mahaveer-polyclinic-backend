import { z } from "zod";
export const id = z.coerce.number().int().positive();
export const text = z.string().trim().min(1).max(200);
export const note = z.string().trim().max(8000).default("");
export const money = z.coerce.number().int().min(0).max(100000000);
export const phone = z
  .string()
  .transform((v) => {
    const digits = v.replace(/\D/g, "");
    return digits.length === 10 ? "91" + digits : digits;
  })
  .refine(
    (v) => /^\d{10,15}$/.test(v),
    "Enter a valid phone number with 10 to 15 digits.",
  );
export const date = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine(
    (v) =>
      !isNaN(Date.parse(v)) &&
      new Date(v + "T00:00:00Z").toISOString().slice(0, 10) === v,
    "Invalid date",
  );
export const dob = date.refine(
  (v) =>
    v <=
      new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(
        new Date(),
      ) && v >= "1900-01-01",
  "Check date of birth.",
);
export const gender = z.enum(["female", "male", "other", "unspecified"]);
export const patientSchema = z.object({
  name: text,
  phone,
  date_of_birth: dob,
  gender,
  consent: z.literal(true),
  email: z.union([z.string().email(), z.literal("")]).default(""),
  address: note,
  emergency_contact: z.string().max(100).default(""),
  category: z.string().max(80).default("General"),
  referrer_id: id.nullable().optional(),
  whatsapp_consent: z.boolean().default(false),
  referral_note: z.string().trim().max(500).default(""),
});
export const appointmentSchema = z.object({
  slot_id: id,
  name: text,
  phone,
  date_of_birth: dob,
  gender: gender.default("unspecified"),
  reason: note,
  consent: z.literal(true),
  patient_id: id.optional(),
  referrer_id: id.nullable().optional(),
  whatsapp_consent: z.boolean().default(false),
  referral_note: z.string().trim().max(500).default(""),
});
export const parse = (schema, req) => schema.parse(req.body);
export { z };
