import { readFileSync } from "node:fs";
export function whatsappConfig() {
  let templates = {};
  try {
    templates = JSON.parse(process.env.WHATSAPP_TEMPLATES_JSON || "{}");
  } catch {
    throw new Error("WHATSAPP_TEMPLATES_JSON must be valid JSON");
  }
  return {
    token: process.env.WHATSAPP_ACCESS_TOKEN,
    phoneId: process.env.WHATSAPP_PHONE_NUMBER_ID,
    version: process.env.WHATSAPP_API_VERSION,
    templates,
  };
}
export const whatsappReady = () => {
  const c = whatsappConfig();
  return Boolean(c.token && c.phoneId && /^v\d+\.\d+$/.test(c.version || ""));
};
export async function sendTemplate(phone, event, params) {
  const c = whatsappConfig(),
    t = c.templates[event];
  if (!whatsappReady() || !t?.name) {
    const e = new Error("WhatsApp credentials or approved template missing");
    e.code = "CONFIG_MISSING";
    throw e;
  }
  const normalized = phone.replace(/\D/g, "");
  const to = normalized.length === 10 ? "91" + normalized : normalized;
  const components = [
    {
      type: "body",
      parameters: params.map((text) => ({
        type: "text",
        text: String(text).slice(0, 1024),
      })),
    },
  ];
  if (event === "auth_otp")
    components.push({
      type: "button",
      sub_type: "url",
      index: "0",
      parameters: [{ type: "text", text: String(params[0]) }],
    });
  const r = await fetch(
    `https://graph.facebook.com/${c.version}/${c.phoneId}/messages`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${c.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        to,
        type: "template",
        template: {
          name: t.name,
          language: { code: t.language || "en" },
          components,
        },
      }),
      signal: AbortSignal.timeout(12000),
    },
  );
  const body = await r.json();
  if (!r.ok || !body.messages?.[0]?.id) {
    const e = new Error("WhatsApp provider rejected the message");
    e.code = String(body.error?.code || r.status);
    throw e;
  }
  return body.messages[0].id;
}
