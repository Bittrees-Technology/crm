import { before, after, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, generateKeyPairSync } from "node:crypto";
import { spawnSync } from "node:child_process";
import { Pool } from "pg";
import { schema } from "../lib/db";
import { workItemSchema as originalSchema } from "./fixtures/work-item-schema-v1";
import { workRevisionSchema } from "../lib/work-revision-schema";
import { canonical, signWorkPayload, domains } from "../lib/work-item-crypto";

let db: Pool, admin: Pool, namespace: string;
before(async () => {
  const url = new URL(process.env.DATABASE_URL ?? "");
  assert.equal(url.hostname, "127.0.0.1");
  assert.equal(url.pathname, "/crm_test");
  namespace = "revision_migration_" + randomUUID().replaceAll("-", "");
  admin = new Pool({ connectionString: url.toString() });
  await admin.query(`CREATE SCHEMA ${namespace}`);
  db = new Pool({
    connectionString: url.toString(),
    options: "-csearch_path=" + namespace,
    max: 1,
  });
  await db.query(schema);
  await db.query(originalSchema);
});
after(async () => {
  await db?.end();
  if (admin) {
    await admin.query(`DROP SCHEMA ${namespace} CASCADE`);
    await admin.end();
  }
});
test("explicit additive migration backfills definition revision 1 without resetting records or signed receipts", async () => {
  const owner = randomUUID(),
    workspace = randomUUID(),
    task = randomUUID(),
    work = randomUUID(),
    eventId = randomUUID();
  await db.query("INSERT INTO users(id,name) VALUES($1,'Historical fixture')", [
    owner,
  ]);
  await db.query(
    "INSERT INTO workspaces(id,name) VALUES($1,'Historical fixture')",
    [workspace],
  );
  await db.query(
    "INSERT INTO records(id,workspace_id,kind,data,version) VALUES($1,$2,'tasks',$3,2)",
    [task, workspace, { name: "Synthetic historical task" }],
  );
  await db.query(
    "INSERT INTO crm_work_items(work_id,task_id,workspace_id) VALUES($1,$2,$3)",
    [work, task, workspace],
  );
  await db.query("BEGIN");
  try {
    await db.query("SELECT set_config('crm.work_item_write','v1',true)");
    await db.query(
      "UPDATE records SET data=data||$1::jsonb,version=3 WHERE id=$2",
      [
        {
          workId: work,
          status: "needs_review",
          evidence: [],
          reviewState: "pending",
        },
        task,
      ],
    );
    await db.query("COMMIT");
  } catch (e) {
    await db.query("ROLLBACK");
    throw e;
  }
  const key = generateKeyPairSync("ed25519");
  const envelope = signWorkPayload(
    {
      version: 1,
      eventId,
      workId: work,
      workRevision: 2,
      fixture: "Historical signed bytes, never re-numbered",
    },
    domains.event,
    key.privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
  );
  await db.query(
    "INSERT INTO crm_work_item_outbox(event_id,work_id,work_revision,event_type,envelope) VALUES($1,$2,2,'work.created',$3)",
    [eventId, work, envelope],
  );
  const before = (await db.query("SELECT * FROM records WHERE id=$1", [task]))
    .rows[0];
  const bytes = canonical(
    (
      await db.query(
        "SELECT envelope FROM crm_work_item_outbox WHERE event_id=$1",
        [eventId],
      )
    ).rows[0].envelope,
  );
  await db.query(workRevisionSchema);
  await db.query(workRevisionSchema);
  assert.deepEqual(
    (await db.query("SELECT * FROM records WHERE id=$1", [task])).rows[0],
    before,
  );
  assert.equal(
    (
      await db.query(
        "SELECT work_revision FROM crm_work_items WHERE work_id=$1",
        [work],
      )
    ).rows[0].work_revision,
    1,
  );
  assert.equal(
    canonical(
      (
        await db.query(
          "SELECT envelope FROM crm_work_item_outbox WHERE event_id=$1",
          [eventId],
        )
      ).rows[0].envelope,
    ),
    bytes,
  );
  await assert.rejects(
    db.query("UPDATE crm_work_items SET work_revision=2 WHERE work_id=$1", [
      work,
    ]),
    { code: "23514" },
  );
  const negative = await db.connect();
  try {
    await negative.query("BEGIN");
    await negative.query("SELECT set_config('crm.work_item_write','v1',true)");
    await assert.rejects(
      negative.query(
        "UPDATE records SET data=jsonb_set(data,'{status}','\"done\"'),version=4 WHERE id=$1",
        [task],
      ),
      { code: "23514" },
    );
  } finally {
    await negative.query("ROLLBACK");
    negative.release();
  }
});
test("revision migration dry-run opens no database and only reviewed apply flag is accepted", () => {
  const args = ["--import", "tsx", "scripts/migrate-work-revision.ts"],
    options = {
      env: { ...process.env, DATABASE_URL: "invalid-no-database" },
      encoding: "utf8" as const,
    };
  const preview = spawnSync(process.execPath, args, options);
  assert.equal(preview.status, 0, preview.stderr);
  assert.equal(JSON.parse(preview.stdout).applied, false);
  const invalid = spawnSync(process.execPath, [...args, "--apply"], options);
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /Only --apply-reviewed-schema/);
});
