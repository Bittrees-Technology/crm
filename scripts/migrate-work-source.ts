import { createHash } from "node:crypto";
import { transaction, pool } from "../lib/db";
import { workSourceSchema } from "../lib/work-source-schema";
let opened = false;
async function main() {
  const args = process.argv.slice(2);
  if (args.some((a) => a !== "--apply-reviewed-schema") || args.length > 1)
    throw Error("Only --apply-reviewed-schema is supported");
  const plan = {
    version: 1,
    migration: "crm-work-source-v1.1",
    sha256: createHash("sha256").update(workSourceSchema).digest("hex"),
    applied: false,
    requires: "--apply-reviewed-schema",
  };
  if (!args.includes("--apply-reviewed-schema")) {
    console.log(JSON.stringify(plan));
    return;
  }
  opened = true;
  await transaction(async (db) => {
    await db.query("SELECT pg_advisory_xact_lock(73492019)");
    await db.query(workSourceSchema);
  });
  console.log(JSON.stringify({ ...plan, applied: true }));
}
main()
  .catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    if (opened) await pool().end();
  });
