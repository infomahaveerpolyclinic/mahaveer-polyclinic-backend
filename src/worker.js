import { maintenance, deliverNotifications } from "./jobs.js";
import { close } from "./db.js";
let stopping = false,
  timer;
async function tick() {
  try {
    await maintenance();
    await deliverNotifications();
  } catch (e) {
    console.error("Worker operation failed:", e.code || e.name);
  }
  if (!stopping) timer = setTimeout(tick, 30000);
}
process.on("SIGTERM", async () => {
  stopping = true;
  clearTimeout(timer);
  await close();
});
await tick();
