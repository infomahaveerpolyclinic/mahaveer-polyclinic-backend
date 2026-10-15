# WhatsApp Cloud API setup

Use your clinic's Meta WhatsApp Business account and phone number. Configure `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, a supported `WHATSAPP_API_VERSION` in the form `vNN.N`, `WHATSAPP_APP_SECRET` and a random `WHATSAPP_VERIFY_TOKEN`. Register `https://YOUR_API_HOST/api/webhooks/whatsapp` for verification and message status events. No WhatsApp credentials are sent to the websites.

Create and obtain approval for an authentication template with a copy-code button and the utility templates below. Template names and language codes must match your approved versions. The ordered body variables are part of the backend contract; use exactly the indicated parameter count. OTP also supplies the code to the button URL parameter. Template approval and provider account eligibility cannot be supplied by the source code.

| Event key | Ordered body parameters | Intended message |
| --- | --- | --- |
| `auth_otp` | code | Your verification code; expires in five minutes |
| `registration` | patient name, profile link | Thank you for registering; view your account |
| `appointment_booked` | appointment reference, doctor, visit time, fee, appointment link | Slot held awaiting payment |
| `token_issued` | token number, visit date, scheduled time, appointment link | Payment complete; your token and visit time |
| `queue_reminder` | token number, patients ahead, estimated minutes, appointment link | Please prepare for your approximate turn |
| `token_called` | token number, appointment link | Please approach reception/the service desk |
| `payment_confirmed` | invoice reference, received amount, bills link | Payment recorded; view receipt |
| `refund_confirmed` | invoice reference, recorded refund amount, bills link | Refund recorded; view ledger |
| `payment_rejected` | submitted reference, bills link | Payment reference needs checking |
| `lab_booked` | sample reference, collection mode, reports link | Lab registration received |
| `report_ready` | sample reference, reports link | Reviewed report is available |
| `order_update` | order reference, status text, orders link | Pharmacy order status update |

A configuration skeleton is in `whatsapp-templates.example.json`. Replace each template name with your actual approved name and language, then put the JSON object in the private `WHATSAPP_TEMPLATES_JSON` environment variable on API and worker. Do not treat these example names as approved templates.

Patients explicitly opt in to care messages; they can withdraw that consent in their profile, and reception can record the same choice. Authentication OTP uses consent requested for that verification attempt. Sensitive bill/report content is accessed through authenticated portal links rather than public attachments. Never put a diagnosis in message template parameters.

Run `npm run worker` as a separate PostgreSQL-connected process. Admin → Operations shows notification status and permits retrying failed/blocked deliveries. The outbox records provider IDs and delivery/read status when callbacks arrive. Missing configuration leaves work pending/blocked rather than pretending a message was sent. Check logs and approval status if registration reports that verification is unavailable.

References: [Meta's WhatsApp Cloud API collection](https://www.postman.com/meta/whatsapp-business-platform/collection/wlk6lh4/whatsapp-cloud-api), [Meta's authentication copy-code example](https://www.postman.com/meta/whatsapp-business-platform/request/6vkv46u/create-authentication-template-w-otp-copy-code-button). Actual delivery and templates must be tested using your provider's permitted test recipients before public registration is enabled.
