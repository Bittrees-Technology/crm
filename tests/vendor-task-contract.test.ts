import { before, beforeEach, after, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { pool, schema } from "../lib/db";
import { HttpError, recordSchema } from "../lib/model";
import { saveRecord, deleteRecord } from "../lib/service";
import { saveDraft } from "../lib/lead-drafts";
import { datasetConnect, datasetAgent } from "../lib/datasets";
import { configureProject, projectTools } from "../lib/project-automation";
import { datasetOperationLimit } from "../lib/dataset-rate-limit";
import { hash } from "../lib/auth";
import { vendorAcceptance } from "../lib/vendor-research-model";

const owner = randomUUID(),
  other = randomUUID(),
  workspace = randomUUID();
const namespace = "vendor_contract_" + randomUUID().replaceAll("-", "");
let admin: Pool,
  project: any,
  elsewhere: any,
  org: any,
  first: any,
  second: any;
let token: string, draftId: string;
const call = (name: string, args: any) =>
  datasetAgent(token, name, args) as Promise<any>;
const conflict = (e: unknown) => e instanceof HttpError && e.status === 409;
const metadata = () => ({
  kind: "vendor-verification",
  version: 1,
  organizationId: org.id,
  vendorName: "Synthetic vendor",
  productName: "Synthetic product",
  homepage: "https://vendor.example.com",
  approvedHosts: ["vendor.example.com"],
  unresolved: ["Shipping remains unresolved."],
  acceptance: [...vendorAcceptance],
});
// Seed reviewed/legacy task state directly in the disposable schema. The public
// save path correctly refuses to create vendor scope without the batch linker.
async function task(data: any = {}, kind = "tasks") {
  const saved = (
    await pool().query(
      "INSERT INTO records(id,workspace_id,kind,data) VALUES($1,$2,$3,$4) RETURNING *",
      [
        randomUUID(),
        workspace,
        kind,
        JSON.stringify(
          recordSchema.parse({
            name: "Vendor review",
            description: "Review public evidence only.",
            projectId: project.id,
            ownerId: owner,
            category: "AI review",
            organizationId: org.id,
            vendorResearch: metadata(),
            ...data,
          }),
        ),
      ],
    )
  ).rows[0];
  await pool().query(
    "INSERT INTO record_private_notes(record_id,author_id,content) VALUES($1,$2,'PRIVATE OWNER NOTE')",
    [saved.id, owner],
  );
  return saved;
}
const claim = (t: any, runId = randomUUID()) =>
  call("tasks.claim", {
    projectId: project.id,
    runId,
    taskId: t.id,
    version: t.version,
  });
async function noRun(runId: string) {
  assert.equal(
    (await pool().query("SELECT 1 FROM project_ai_runs WHERE id=$1", [runId]))
      .rowCount,
    0,
  );
  assert.equal(
    (await pool().query("SELECT 1 FROM records WHERE kind='notes'")).rowCount,
    0,
  );
}
before(async () => {
  const url = new URL(process.env.DATABASE_URL!);
  assert.ok(["localhost", "127.0.0.1"].includes(url.hostname));
  assert.equal(url.pathname, "/crm_test");
  admin = new Pool({ connectionString: url.href });
  await admin.query(`CREATE SCHEMA ${namespace}`);
  url.searchParams.set("options", `-c search_path=${namespace}`);
  process.env.DATABASE_URL = url.href;
  process.env.CRM_LEADS_ENABLED = "true";
  await pool().query(schema);
  await pool().query(
    "INSERT INTO users(id,name) VALUES($1,'Contract owner'),($2,'Other owner')",
    [owner, other],
  );
  await pool().query(
    "INSERT INTO workspaces(id,name) VALUES($1,'Vendor contract')",
    [workspace],
  );
  await pool().query(
    "INSERT INTO members(workspace_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'owner')",
    [workspace, owner, other],
  );
});
beforeEach(async () => {
  await pool().query(
    "TRUNCATE records,audit,lead_drafts RESTART IDENTITY CASCADE",
  );
  project = await saveRecord(owner, workspace, {
    kind: "projects",
    data: { name: "Connected vendor project" },
  });
  elsewhere = await saveRecord(owner, workspace, {
    kind: "projects",
    data: { name: "Other project" },
  });
  org = await saveRecord(owner, workspace, {
    kind: "organizations",
    data: { name: "Synthetic vendor" },
  });
  first = await task();
  second = await task();
  draftId = randomUUID();
  await saveDraft(owner, {
    id: draftId,
    name: "Vendor contract",
    version: 0,
    entries: [],
  });
  token = (await datasetConnect(owner, { id: draftId })).token!;
  await configureProject(owner, {
    datasetId: draftId,
    projectId: project.id,
    autoLeads: false,
    tasks: true,
  });
});
after(async () => {
  await pool().end();
  await admin.query(`DROP SCHEMA ${namespace} CASCADE`);
  await admin.end();
});

test("vendor page returns only flat validated vendor fields, in stable ID pages", async () => {
  await task({ category: "Ordinary", vendorResearch: undefined });
  await task({ vendorResearch: undefined });
  const page = await call("tasks.vendor", { projectId: project.id, limit: 1 });
  const ids = [first.id, second.id].sort();
  assert.deepEqual(
    page.tasks.map((t: any) => t.id),
    ids.slice(0, 1),
  );
  assert.equal(page.truncated, true);
  assert.equal(page.nextAfterId, ids[0]);
  assert.ok(Number.isFinite(Date.parse(page.checkedAt)));
  assert.deepEqual(
    Object.keys(page.tasks[0]).sort(),
    [
      "id",
      "version",
      "updatedAt",
      "name",
      "description",
      "category",
      "status",
      "organizationId",
      "vendorResearch",
    ].sort(),
  );
  assert.equal(page.tasks[0].organizationId, org.id);
  assert.deepEqual(page.tasks[0].vendorResearch, metadata());
  assert.ok(!JSON.stringify(page).includes("PRIVATE OWNER NOTE"));
  const next = await call("tasks.vendor", {
    projectId: project.id,
    afterId: page.nextAfterId,
  });
  assert.deepEqual(
    next.tasks.map((t: any) => t.id),
    ids.slice(1),
  );
  assert.equal(next.truncated, false);
  assert.equal(next.nextAfterId, null);
  assert.equal(
    (await call("tasks.vendor", { projectId: project.id, afterId: ids[1] }))
      .tasks.length,
    0,
  );
});

test("vendor page skips invalid JSON and organization mismatches across scan batches", async () => {
  // Legacy/corrupt JSON fixtures bypass recordSchema; no production mutation.
  const base = {
    ...first.data,
    vendorResearch: { ...metadata(), extra: "invalid" },
  };
  const ordered = [first.id, second.id].sort();
  await pool().query(
    "INSERT INTO records(id,workspace_id,kind,data) SELECT ('00000000-0000-4000-8000-' || lpad(i::text,12,'0'))::uuid,$1,'tasks',$2::jsonb FROM generate_series(1,102) i",
    [workspace, JSON.stringify(base)],
  );
  await task({ organizationId: "", vendorResearch: metadata() });
  const page = await call("tasks.vendor", { projectId: project.id, limit: 1 });
  assert.equal(page.tasks[0].id, ordered[0]);
  assert.equal(page.truncated, true);
  const next = await call("tasks.vendor", {
    projectId: project.id,
    afterId: page.nextAfterId,
  });
  assert.deepEqual(
    next.tasks.map((t: any) => t.id),
    ordered.slice(1),
  );
  assert.equal(next.truncated, false);
});

test("exact vendor claim returns requested ID/version and organization metadata", async () => {
  const result = await claim(second);
  assert.equal(result.task.id, second.id);
  assert.equal(result.task.version, second.version);
  assert.equal(result.task.data.organizationId, org.id);
  assert.deepEqual(result.task.data.vendorResearch, metadata());
  assert.equal(result.task.data.status, "Open");
  assert.equal(result.task.data.category, "AI review");
  assert.equal(
    (await pool().query("SELECT task_id FROM project_ai_runs")).rows[0].task_id,
    second.id,
  );
});

test("legacy ordinary claim skips older linked vendors and preserves ordinary finish receipt replay", async () => {
  const ordinary = await task({
    name: "Ordinary AI draft",
    category: "AI draft",
    vendorResearch: undefined,
  });
  await pool().query(
    "UPDATE records SET created_at='2000-01-01' WHERE id=ANY($1::uuid[])",
    [[first.id, second.id]],
  );
  await pool().query("UPDATE records SET created_at='2001-01-01' WHERE id=$1", [
    ordinary.id,
  ]);
  const runId = randomUUID(),
    args = { projectId: project.id, runId };
  const selected = await call("tasks.claim", args);
  assert.equal(selected.task.id, ordinary.id);
  assert.equal(selected.task.data.vendorResearch, undefined);
  assert.equal(
    (
      await pool().query(
        "SELECT 1 FROM project_ai_runs WHERE task_id=ANY($1::uuid[])",
        [[first.id, second.id]],
      )
    ).rowCount,
    0,
  );
  assert.deepEqual((await call("tasks.claim", args)).task, selected.task);
  let modelCalls = 0;
  const generate = () => {
    modelCalls++;
    return "Deterministic fictional ordinary draft; review before use.";
  };
  const pending = { ...args, result: generate() };
  const committed = await call("tasks.finish", pending); // Caller loses this reply.
  assert.deepEqual(await call("tasks.finish", pending), committed);
  assert.equal(modelCalls, 1);
  assert.equal(
    (await pool().query("SELECT 1 FROM records WHERE kind='notes'")).rowCount,
    1,
  );
  assert.deepEqual(await call("tasks.claim", args), {
    runId,
    task: null,
    completed: true,
  });
  assert.equal(
    (await claim(first)).task.id,
    first.id,
    "Exact vendor path remains available after ordinary selection.",
  );
});

test("selector-free vendor replay denies while exact live retry and duplicate finish retain their own contracts", async () => {
  const runId = randomUUID(),
    selected = await claim(first, runId);
  const before = (
    await pool().query("SELECT * FROM project_ai_runs WHERE id=$1", [runId])
  ).rows[0];
  await assert.rejects(
    call("tasks.claim", { projectId: project.id, runId }),
    conflict,
  );
  assert.deepEqual(
    (await pool().query("SELECT * FROM project_ai_runs WHERE id=$1", [runId]))
      .rows[0],
    before,
  );
  assert.deepEqual((await claim(first, runId)).task, selected.task);
  const pending = {
    projectId: project.id,
    runId,
    result:
      "Fictional vendor draft only; shipping and warranty remain unresolved.",
  };
  const receipt = await call("tasks.finish", pending);
  assert.deepEqual(await call("tasks.finish", pending), receipt);
  await assert.rejects(
    claim(first, runId),
    conflict,
    "Completed exact claim remains ineligible; finish receipt replay is separate.",
  );
  assert.equal(
    (await pool().query("SELECT 1 FROM records WHERE kind='notes'")).rowCount,
    1,
  );
  assert.equal(
    (await pool().query("SELECT 1 FROM project_ai_runs")).rowCount,
    1,
  );
});

test("vendor-only queue including null or malformed tags produces no ordinary lease", async () => {
  const malformed = await task();
  const nullTag = await task();
  await pool().query(
    "UPDATE records SET data=jsonb_set(data,'{vendorResearch}',$2::jsonb) WHERE id=$1",
    [malformed.id, JSON.stringify({ kind: "invalid" })],
  );
  await pool().query(
    "UPDATE records SET data=jsonb_set(data,'{vendorResearch}','null'::jsonb) WHERE id=$1",
    [nullTag.id],
  );
  const runId = randomUUID();
  assert.deepEqual(
    await call("tasks.claim", { projectId: project.id, runId }),
    { task: null },
  );
  await noRun(runId);
  assert.equal(
    (await pool().query("SELECT 1 FROM project_ai_runs")).rowCount,
    0,
  );
});

test("stale version and project moves return 409 without a claim or result", async () => {
  await saveRecord(owner, workspace, {
    id: first.id,
    kind: "tasks",
    version: first.version,
    data: { ...first.data, dueDate: "2026-12-20" },
  });
  const staleRun = randomUUID();
  await assert.rejects(claim(first, staleRun), conflict);
  await noRun(staleRun);
  const moved = await task({ projectId: elsewhere.id });
  const movedRun = randomUUID();
  await assert.rejects(claim(moved, movedRun), conflict);
  await noRun(movedRun);
});

test("ordinary, invalid, archived, done and non-task records cannot be exact vendor claims", async () => {
  const ordinary = await task({
    category: "Ordinary",
    vendorResearch: undefined,
  });
  const nonVendor = await task({ vendorResearch: undefined });
  const mismatch = await task({ organizationId: "" });
  const done = await task({ status: "Done" });
  const wrongKind = await task({}, "organizations");
  const archived = await task();
  await deleteRecord(owner, workspace, archived.id, archived.version);
  for (const t of [ordinary, nonVendor, mismatch, done, wrongKind, archived]) {
    const run = randomUUID();
    await assert.rejects(claim(t, run), conflict);
    await noRun(run);
  }
});

test("live competing run is refused; same run retry preserves the original claim", async () => {
  const run = randomUUID();
  const initial = await claim(first, run);
  const before = (
    await pool().query("SELECT * FROM project_ai_runs WHERE id=$1", [run])
  ).rows[0];
  const retry = await claim(first, run);
  assert.deepEqual(retry.task, initial.task);
  assert.equal(retry.completed, false);
  assert.deepEqual(
    (await pool().query("SELECT * FROM project_ai_runs WHERE id=$1", [run]))
      .rows[0],
    before,
  );
  const competing = randomUUID();
  await assert.rejects(claim(first, competing), conflict);
  await noRun(competing);
  await assert.rejects(claim(second, run), conflict);
  assert.equal(
    (await pool().query("SELECT 1 FROM project_ai_runs")).rowCount,
    1,
  );
});

test("concurrent exact claims admit only one run", async () => {
  const results = await Promise.allSettled([claim(first), claim(first)]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  const refused = results.find(
    (r) => r.status === "rejected",
  ) as PromiseRejectedResult;
  assert.ok(conflict(refused.reason));
  assert.equal(
    (await pool().query("SELECT 1 FROM project_ai_runs")).rowCount,
    1,
  );
});

test("owner, connected project, kind and archive boundaries apply to page and exact claim", async () => {
  const foreign = await task({ ownerId: other });
  const moved = await task({ projectId: elsewhere.id });
  const nonTask = await task({}, "organizations");
  const archived = await task();
  await deleteRecord(owner, workspace, archived.id, archived.version);
  assert.deepEqual(
    (await call("tasks.vendor", { projectId: project.id })).tasks.map(
      (t: any) => t.id,
    ),
    [first.id, second.id].sort(),
  );
  for (const t of [foreign, moved, nonTask, archived])
    await assert.rejects(claim(t), conflict);
  await assert.rejects(
    call("tasks.vendor", { projectId: elsewhere.id }),
    (e: any) => e.status === 403,
  );
  await assert.rejects(
    call("tasks.claim", {
      projectId: elsewhere.id,
      taskId: moved.id,
      version: moved.version,
      runId: randomUUID(),
    }),
    (e: any) => e.status === 403,
  );
  await configureProject(owner, {
    datasetId: draftId,
    projectId: project.id,
    autoLeads: false,
    tasks: false,
  });
  await assert.rejects(
    call("tasks.vendor", { projectId: project.id }),
    (e: any) => e.status === 403,
  );
  await assert.rejects(claim(first), (e: any) => e.status === 403);
});

test("strict inputs require a paired exact selector and bounded vendor page", async () => {
  for (const fields of [
    { taskId: first.id },
    { version: 1 },
    { taskId: first.id, version: 0 },
    { taskId: first.id, version: 1.5 },
    { extra: true },
  ])
    await assert.rejects(
      call("tasks.claim", {
        projectId: project.id,
        runId: randomUUID(),
        ...fields,
      }),
    );
  for (const fields of [
    { limit: 0 },
    { limit: 101 },
    { limit: 1.5 },
    { afterId: null },
    { afterId: "bad" },
    { extra: true },
  ])
    await assert.rejects(
      call("tasks.vendor", { projectId: project.id, ...fields }),
    );
  assert.equal(
    (await pool().query("SELECT 1 FROM project_ai_runs")).rowCount,
    0,
  );
});

test("vendor discovery is read-only and uses the dataset read rate lane", async () => {
  const tool = projectTools.find((t) => t.name === "tasks.vendor")!;
  assert.equal(tool.annotations.readOnlyHint, true);
  assert.equal((tool.inputSchema as any).additionalProperties, false);
  const claimSchema = projectTools.find((t) => t.name === "tasks.claim")!
    .inputSchema as any;
  assert.deepEqual(claimSchema.dependentRequired, {
    taskId: ["version"],
    version: ["taskId"],
  });
  const bearer = randomUUID();
  for (let i = 0; i < 41; i++)
    await datasetOperationLimit(bearer, {
      jsonrpc: "2.0",
      method: "tools/call",
      params: { name: "tasks.vendor" },
    });
  assert.equal(
    (
      await pool().query("SELECT hits FROM rate_limits WHERE key=$1", [
        hash(`dataset:read:${hash(bearer)}`),
      ])
    ).rows[0].hits,
    41,
  );
  assert.equal(
    (
      await pool().query("SELECT 1 FROM rate_limits WHERE key=$1", [
        hash(`dataset:write:${hash(bearer)}`),
      ])
    ).rowCount,
    0,
  );
});
