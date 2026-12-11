import { before, beforeEach, after, test } from "node:test";
import assert from "node:assert/strict";
import { vendorResearchSchema as aiVendorResearchSchema } from "./fixtures/vendor-worker-schema";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Pool } from "pg";
import { pool, schema } from "../lib/db";
import { recordSchema, type CrmRecord } from "../lib/model";
import { saveRecord, importRecords } from "../lib/service";
import { digest } from "../lib/work-item-crypto";
import {
  reviewVendorLinks,
  applyReviewedVendorLinks,
  mercadoProjectId,
  deriveVendorResearch,
} from "../lib/vendor-linker";
import {
  vendorAcceptance,
  vendorResearchSchema,
} from "../lib/vendor-research-model";

const actorId = randomUUID(),
  editor = randomUUID(),
  workspaceId = randomUUID();
const scope = { actorId, workspaceId, ownerId: actorId };
const orgs = Array.from({ length: 8 }, (_, i) => ({
  id: randomUUID(),
  name: `Synthetic Vendor ${i}`,
  host: `www.vendor${i}.example.com`,
}));
const ids = Array.from({ length: 58 }, () => randomUUID()).sort();
const inventory = {
  count: 58,
  projectId: mercadoProjectId,
  tasks: ids.map((id) => ({ id, version: 1 })),
};
const isolated = "vendor_link_" + randomUUID().replaceAll("-", "");
let admin: Pool;
before(async () => {
  const url = new URL(process.env.DATABASE_URL!);
  if (
    !["localhost", "127.0.0.1"].includes(url.hostname) ||
    url.pathname !== "/crm_test"
  )
    throw Error("Disposable local crm_test required");
  admin = new Pool({ connectionString: url.href });
  await admin.query(`CREATE SCHEMA ${isolated}`);
  url.searchParams.set("options", `-c search_path=${isolated}`);
  process.env.DATABASE_URL = url.href;
  await pool().query(schema);
  await pool().query(
    "INSERT INTO users(id,name) VALUES($1,'Synthetic owner'),($2,'Synthetic editor')",
    [actorId, editor],
  );
  await pool().query(
    "INSERT INTO workspaces(id,name) VALUES($1,'Synthetic vendors')",
    [workspaceId],
  );
  await pool().query(
    "INSERT INTO members(workspace_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'editor')",
    [workspaceId, actorId, editor],
  );
});
beforeEach(async () => {
  await pool().query("TRUNCATE records,audit RESTART IDENTITY CASCADE");
  await pool().query(
    "UPDATE members SET role='owner',scope_ids=NULL WHERE user_id=$1",
    [actorId],
  );
  await insert(mercadoProjectId, "projects", { name: "Mercado" });
  for (const org of orgs)
    await insert(org.id, "organizations", {
      name: org.name,
      website: `https://${org.host}`,
    });
  for (const [i, id] of ids.entries()) {
    const org = orgs[i % 8];
    await insert(id, "tasks", {
      name:
        i < 7
          ? `Verify dealer terms: Product ${i}`
          : `${org.name}: verify Product ${i}`,
      category: "Vendor",
      status: "Open",
      source: "AI research",
      ownerId: actorId,
      organizationId: org.id,
      website: `https://${org.host}`,
      description:
        "Original description remains unchanged.\nUnresolved: price, shipping to Nevada; shipping to Portugal, taxes, warranty.\nhttps://vendor.example.com/citation",
    });
    await pool().query(
      "INSERT INTO audit(workspace_id,actor_id,action,record_id,detail) VALUES($1,$2,'Existing activity',$3,'{}')",
      [workspaceId, actorId, id],
    );
  }
  await pool().query(
    "INSERT INTO record_private_notes(record_id,author_id,content) VALUES($1,$2,'Synthetic private note')",
    [ids[0], actorId],
  );
});
after(async () => {
  await pool().end();
  await admin.query(`DROP SCHEMA ${isolated} CASCADE`);
  await admin.end();
});
async function insert(id: string, kind: string, data: unknown) {
  await pool().query(
    "INSERT INTO records(id,workspace_id,kind,data) VALUES($1,$2,$3,$4)",
    [id, workspaceId, kind, recordSchema.parse(data)],
  );
}
async function task(id = ids[0]): Promise<CrmRecord> {
  return (await pool().query("SELECT * FROM records WHERE id=$1", [id]))
    .rows[0];
}
async function report() {
  return reviewVendorLinks(scope, inventory);
}
async function countAudit() {
  return Number(
    (await pool().query("SELECT count(*) FROM audit")).rows[0].count,
  );
}

test("58-task transaction dry-run groups current vendor records and exact plans without writes", async () => {
  const r = await report();
  assert.deepEqual(r.counts, {
    requested: 58,
    planned: 58,
    refused: 0,
    alreadyLinked: 0,
  });
  assert.equal(r.groups.length, 8);
  assert.equal(await countAudit(), 58);
  assert.equal((await task()).version, 1);
  const plans = r.groups.flatMap((g) => g.tasks);
  for (const [i, id] of ids.entries()) {
    const p = plans.find((p) => p.taskId === id)!;
    assert.equal(p.changes.vendorResearch.productName, `Product ${i}`);
    assert.equal(p.changes.vendorResearch.vendorName, orgs[i % 8].name);
    assert.deepEqual(p.changes.vendorResearch.approvedHosts, [
      orgs[i % 8].host,
    ]);
    assert.deepEqual(p.changes.vendorResearch.unresolved, [
      "price",
      "shipping to Nevada",
      "shipping to Portugal",
      "taxes",
      "warranty",
    ]);
    assert.deepEqual(p.changes.vendorResearch.acceptance, vendorAcceptance);
  }
});
test("reviewed apply preserves all other fields, activity, notes, visibility and increments versions once", async () => {
  await pool().query("UPDATE records SET visibility_ids=$2 WHERE id=$1", [
    ids[0],
    [actorId],
  ]);
  const before = await task(),
    r = await report();
  assert.deepEqual(await applyReviewedVendorLinks(r, r.reportDigest, true), {
    linked: 58,
    alreadyLinked: 0,
    reportDigest: r.reportDigest,
  });
  const after = await task();
  assert.equal(after.version, 2);
  assert.equal(after.data.status, "Open");
  assert.deepEqual(after.data, {
    ...before.data,
    ...r.groups.flatMap((g) => g.tasks).find((p) => p.taskId === ids[0])!
      .changes,
  });
  assert.deepEqual(after.visibility_ids, before.visibility_ids);
  assert.equal(String(after.stage_changed_at), String(before.stage_changed_at));
  assert.equal(await countAudit(), 116);
  assert.equal(
    (
      await pool().query(
        "SELECT count(*) FROM audit WHERE action='Existing activity'",
      )
    ).rows[0].count,
    "58",
  );
  assert.equal(
    (await pool().query("SELECT content FROM record_private_notes")).rows[0]
      .content,
    "Synthetic private note",
  );
});
test("same reviewed report reconciles lost reply without duplicate activity or overwritten links", async () => {
  const r = await report();
  await applyReviewedVendorLinks(r, r.reportDigest, true);
  assert.equal(
    (
      await applyReviewedVendorLinks(
        JSON.parse(JSON.stringify(r)),
        r.reportDigest,
        true,
      )
    ).alreadyLinked,
    58,
  );
  assert.equal(await countAudit(), 116);
  assert.equal((await task()).version, 2);
  const next = await report();
  assert.equal(next.counts.planned, 0);
  assert.equal(next.counts.alreadyLinked, 58);
  await assert.rejects(applyReviewedVendorLinks(next, next.reportDigest, true));
});

test("two concurrent applies serialize and produce one link/activity per task", async () => {
  const r = await report();
  const results = await Promise.all([
    applyReviewedVendorLinks(r, r.reportDigest, true),
    applyReviewedVendorLinks(r, r.reportDigest, true),
  ]);
  assert.deepEqual(
    results.map((r) => r.linked).sort((a, b) => a - b),
    [0, 58],
  );
  assert.deepEqual(
    results.map((r) => r.alreadyLinked).sort((a, b) => a - b),
    [0, 58],
  );
  assert.equal(await countAudit(), 116);
  assert.equal((await task()).version, 2);
});
test("non-Vendor, archived, non-Open and already project-linked tasks are refused", async () => {
  for (const [i, patch] of [
    { category: "AI draft" },
    { status: "Done" },
    { projectId: mercadoProjectId },
  ].entries())
    await pool().query("UPDATE records SET data=data||$2::jsonb WHERE id=$1", [
      ids[i],
      patch,
    ]);
  await pool().query("UPDATE records SET archived_at=now() WHERE id=$1", [
    ids[3],
  ]);
  const r = await report();
  assert.equal(r.counts.refused, 4);
  assert.equal(r.counts.planned, 54);
  await assert.rejects(applyReviewedVendorLinks(r, r.reportDigest, true));
  assert.equal(await countAudit(), 58);
});
test("missing website, missing/archived organization, owner mismatch and unknown product prefix are held", async () => {
  const changes = [
    { website: "" },
    { organizationId: "" },
    { ownerId: editor },
    { name: "Unrecognized task" },
  ];
  for (const [i, p] of changes.entries())
    await pool().query("UPDATE records SET data=data||$2::jsonb WHERE id=$1", [
      ids[i],
      p,
    ]);
  await pool().query("UPDATE records SET archived_at=now() WHERE id=$1", [
    orgs[4].id,
  ]);
  const r = await report();
  assert.ok(r.counts.refused >= 5);
  assert.equal(await countAudit(), 58);
});
test("inventory version conflict and late apply conflict roll back every earlier save", async () => {
  const r = await report();
  await pool().query("UPDATE records SET version=version+1 WHERE id=$1", [
    ids.at(-1),
  ]);
  assert.equal((await report()).counts.refused, 1);
  await assert.rejects(
    applyReviewedVendorLinks(r, r.reportDigest, true),
    /changed/,
  );
  assert.equal((await task()).version, 1);
  assert.equal((await task()).data.category, "Vendor");
  assert.equal(await countAudit(), 58);
});
test("organization changes and changed report content cannot be applied", async () => {
  const r = await report();
  const changed = structuredClone(r);
  changed.groups[0].tasks[0].changes.vendorResearch.productName = "Different";
  await assert.rejects(applyReviewedVendorLinks(changed, r.reportDigest, true));
  await pool().query("UPDATE records SET version=version+1 WHERE id=$1", [
    orgs[0].id,
  ]);
  await assert.rejects(applyReviewedVendorLinks(r, r.reportDigest, true));
  assert.equal(await countAudit(), 58);
});
test("existing authority required at review and apply; default apply denies and no new grants", async () => {
  const r = await report();
  await assert.rejects(applyReviewedVendorLinks(r, r.reportDigest));
  await assert.rejects(
    reviewVendorLinks({ ...scope, actorId: editor }, inventory),
  );
  await pool().query("UPDATE members SET role='viewer' WHERE user_id=$1", [
    actorId,
  ]);
  await assert.rejects(applyReviewedVendorLinks(r, r.reportDigest, true));
  await pool().query(
    "UPDATE members SET role='owner',scope_ids=$2 WHERE user_id=$1",
    [actorId, [ids[0]]],
  );
  await assert.rejects(report());
  await assert.rejects(applyReviewedVendorLinks(r, r.reportDigest, true));
  assert.equal(await countAudit(), 58);
});
test("ordinary saves/import cannot forge vendor scope; omission preserves metadata and scope edits deny", async () => {
  const r = await report(),
    p = r.groups.flatMap((g) => g.tasks).find((p) => p.taskId === ids[0])!,
    t = await task();
  await assert.rejects(
    saveRecord(actorId, workspaceId, {
      id: t.id,
      kind: "tasks",
      version: 1,
      data: { ...t.data, ...p.changes },
    }),
  );
  await assert.rejects(
    importRecords(actorId, workspaceId, {
      kind: "organizations",
      rows: [{ name: "Forged", vendorResearch: p.changes.vendorResearch }],
    }),
  );
  await applyReviewedVendorLinks(r, r.reportDigest, true);
  const linked = await task();
  const { vendorResearch, ...omitted } = linked.data;
  await saveRecord(actorId, workspaceId, {
    id: linked.id,
    kind: "tasks",
    version: 2,
    data: { ...omitted, nextAction: "Review result" },
  });
  assert.deepEqual((await task()).data.vendorResearch, vendorResearch);
  await assert.rejects(
    saveRecord(actorId, workspaceId, {
      id: linked.id,
      kind: "tasks",
      version: 3,
      data: { ...omitted, website: "https://other.example.com" },
    }),
  );
  await assert.rejects(
    applyReviewedVendorLinks(r, r.reportDigest, true),
    /held/,
  );
});
test("generated report metadata matches the pinned AI worker schema for every task", async () => {
  const r = await report();
  for (const p of r.groups.flatMap((g) => g.tasks)) {
    assert.deepEqual(
      aiVendorResearchSchema.parse(p.changes.vendorResearch),
      p.changes.vendorResearch,
    );
    assert.deepEqual(p.changes.vendorResearch.acceptance, [
      ...vendorAcceptance,
    ]);
    assert.equal(p.changes.vendorResearch.acceptance.length, 7);
  }
});

test("wire bounds match AI arrays and URL length while preserving exact public-host checks", async () => {
  const r = await report(),
    metadata = r.groups[0].tasks[0].changes.vendorResearch;
  const valid = [
    { ...metadata, acceptance: ["One reviewed criterion"] },
    { ...metadata, acceptance: Array(16).fill("Reviewed criterion") },
    { ...metadata, unresolved: [] },
    { ...metadata, unresolved: Array(16).fill("Open question") },
    {
      ...metadata,
      approvedHosts: ["another.example.com", ...metadata.approvedHosts],
    },
    {
      ...metadata,
      approvedHosts: [
        ...metadata.approvedHosts,
        ...Array.from({ length: 7 }, (_, i) => `host${i}.example.com`),
      ],
    },
    {
      ...metadata,
      homepage:
        "https://vendor.example.com/" +
        "x".repeat(300 - "https://vendor.example.com/".length),
      approvedHosts: ["vendor.example.com"],
    },
  ];
  for (const candidate of valid) {
    assert.equal(vendorResearchSchema.safeParse(candidate).success, true);
    assert.equal(aiVendorResearchSchema.safeParse(candidate).success, true);
  }
  const invalid = [
    { ...metadata, acceptance: [] },
    { ...metadata, acceptance: Array(17).fill("criterion") },
    { ...metadata, acceptance: [""] },
    { ...metadata, acceptance: ["x".repeat(501)] },
    { ...metadata, acceptance: { productIdentity: "Old object" } },
    { ...metadata, unresolved: Array(17).fill("question") },
    { ...metadata, approvedHosts: [] },
    {
      ...metadata,
      approvedHosts: [
        ...metadata.approvedHosts,
        ...Array.from({ length: 8 }, (_, i) => `host${i}.example.com`),
      ],
    },
    {
      ...metadata,
      homepage:
        "https://vendor.example.com/" +
        "x".repeat(301 - "https://vendor.example.com/".length),
      approvedHosts: ["vendor.example.com"],
    },
  ];
  for (const candidate of invalid) {
    assert.equal(vendorResearchSchema.safeParse(candidate).success, false);
    assert.equal(aiVendorResearchSchema.safeParse(candidate).success, false);
  }
  for (const host of [
    "*.example.com",
    "127.0.0.1",
    "vendor.local",
    "example.com/path",
    "example.com:444",
    "EXAMPLE.COM",
  ])
    assert.equal(
      vendorResearchSchema.safeParse({
        ...metadata,
        approvedHosts: [...metadata.approvedHosts, host],
      }).success,
      false,
    );
});

test("strict host, criteria and selection validation", async () => {
  const r = await report(),
    metadata = r.groups[0].tasks[0].changes.vendorResearch;
  for (const homepage of [
    "http://example.com",
    "https://127.0.0.1",
    "https://0x7f000001",
    "https://[::1]",
    "https://vendor.local",
    "https://u:p@example.com",
    "https://example.com:444",
    "https://example.com?q=x",
    "https://example.com#x",
  ])
    assert.equal(
      vendorResearchSchema.safeParse({ ...metadata, homepage }).success,
      false,
      homepage,
    );
  assert.equal(
    vendorResearchSchema.safeParse({
      ...metadata,
      approvedHosts: ["vendor.example.com"],
    }).success,
    false,
  );
  assert.equal(
    vendorResearchSchema.safeParse({
      ...metadata,
      acceptance: { ...vendorAcceptance, warranty: "accepted" },
    }).success,
    false,
  );
  await assert.rejects(
    reviewVendorLinks(scope, {
      ...inventory,
      tasks: [...inventory.tasks.slice(1), inventory.tasks[1]],
    }),
  );
  const t = await task(),
    org = (
      await pool().query("SELECT * FROM records WHERE id=$1", [
        t.data.organizationId,
      ])
    ).rows[0];
  assert.throws(() =>
    deriveVendorResearch(
      { ...t, data: { ...t.data, description: "No unresolved questions" } },
      org,
    ),
  );
});
test("actual CLI defaults to dry-run and report binds all 58 synthetic records", async () => {
  const folder = await mkdtemp(join(tmpdir(), "crm-vendor-cli-"));
  try {
    const inv = join(folder, "inventory.json"),
      out = join(folder, "report.json");
    await writeFile(inv, JSON.stringify(inventory));
    const run = promisify(execFile),
      command = ["--import", "tsx", "scripts/link-reviewed-vendors.ts"];
    const args = [
      ...command,
      "--inventory",
      inv,
      "--actor",
      actorId,
      "--workspace",
      workspaceId,
      "--owner",
      actorId,
      "--report",
      out,
    ];
    const result = await run(process.execPath, args, { env: process.env });
    assert.equal(JSON.parse(result.stdout).planned, 58);
    assert.equal((await stat(out)).mode & 0o777, 0o600);
    assert.equal(await countAudit(), 58);
    const reviewed = JSON.parse(await readFile(out, "utf8"));
    const { reportDigest, ...body } = reviewed;
    assert.equal(digest(body), reportDigest);
    await assert.rejects(run(process.execPath, args, { env: process.env })); // No report overwrite.
    const applied = await run(
      process.execPath,
      [
        ...command,
        "--apply-reviewed-vendor-link",
        "--reviewed-report",
        out,
        "--reviewed-digest",
        reportDigest,
      ],
      { env: process.env },
    );
    assert.equal(JSON.parse(applied.stdout).linked, 58);
    const replay = await run(
      process.execPath,
      [
        ...command,
        "--apply-reviewed-vendor-link",
        "--reviewed-report",
        out,
        "--reviewed-digest",
        reportDigest,
      ],
      { env: process.env },
    );
    assert.equal(JSON.parse(replay.stdout).alreadyLinked, 58);
    assert.equal(await countAudit(), 116);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
