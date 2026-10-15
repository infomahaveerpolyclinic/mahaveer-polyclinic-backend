import { readFile, readdir } from "node:fs/promises";
import { execute, query, close } from "./db.js";
export async function migrate() {
  await execute(
    "CREATE TABLE IF NOT EXISTS schema_migrations(version text PRIMARY KEY,applied_at timestamptz NOT NULL DEFAULT now())",
  );
  for (const file of (await readdir(new URL("../sql/", import.meta.url)))
    .filter((f) => /^\d+.*\.sql$/.test(f))
    .sort()) {
    const version = file.split("_")[0];
    if (
      (
        await query("SELECT 1 FROM schema_migrations WHERE version=$1", [
          version,
        ])
      ).length
    )
      continue;
    await execute(
      await readFile(new URL("../sql/" + file, import.meta.url), "utf8"),
    );
    console.log("Applied schema", version);
  }
}
await migrate();
await close();
