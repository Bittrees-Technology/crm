import { before, after, test } from "node:test";
import assert from "node:assert/strict";
import {
  randomUUID,
  generateKeyPairSync,
  type KeyObject,
  createHash,
} from "node:crypto";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { Pool } from "pg";
import { NextRequest } from "next/server";
import { POST, GET } from "../app/api/[...path]/route";
import { schema } from "../lib/db";
import { recordSchema } from "../lib/model";
import { workItemSchema } from "../lib/work-item-schema";
import { workSourceSchema } from "../lib/work-source-schema";
import { workRevisionSchema } from "../lib/work-revision-schema";
import { canonical, digest, verifyWorkEvent } from "../lib/work-item-crypto";
import { sourceRef } from "../lib/work-item-model";
import { sourceWorkItem } from "../lib/work-source-intake";
import { createCorrectionPilot } from "./fixtures/index-93fd66f/lib/correction-work-source.mjs";
import {
  signEnvelope,
  EVENT_DOMAIN,
} from "./fixtures/index-93fd66f/lib/work-event.mjs";

const pem = (k: KeyObject) =>
  k
    .export({ format: "pem", type: k.type === "private" ? "pkcs8" : "spki" })
    .toString();
const sourceKeys = generateKeyPairSync("ed25519"),
  crmKeys = generateKeyPairSync("ed25519");
const issuer = "https://index.bittrees.org",
  owner = randomUUID(),
  workspace = randomUUID(),
  project = randomUUID();
const envKeys = [
  "CRM_WORK_ITEMS_ENABLED",
  "CRM_WORK_SOURCE_INTAKE_ENABLED",
  "CRM_WORK_EVENT_PRIVATE_KEY",
  "WORK_SOURCE_PUBLIC_KEYS_JSON",
  "WORK_SOURCE_MAPPINGS_JSON",
];
const oldEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
let admin: Pool, db: Pool, previousPool: Pool | undefined, namespace: string;
const globalDb = globalThis as unknown as { crmPool?: Pool };
before(async () => {
  const url = new URL(process.env.DATABASE_URL ?? "");
  assert.equal(url.hostname, "127.0.0.1");
  assert.equal(url.pathname, "/crm_test");
  namespace = "source_" + randomUUID().replaceAll("-", "");
  admin = new Pool({ connectionString: url.toString() });
  await admin.query(`CREATE SCHEMA ${namespace}`);
  db = new Pool({
    connectionString: url.toString(),
    options: "-csearch_path=" + namespace,
    max: 8,
  });
  previousPool = globalDb.crmPool;
  globalDb.crmPool = db;
  await db.query(schema);
  await db.query(workItemSchema);
  await db.query(workSourceSchema);
  await db.query(workRevisionSchema);
  await db.query(workRevisionSchema);
  Object.assign(process.env, {
    CRM_WORK_ITEMS_ENABLED: "1",
    CRM_WORK_SOURCE_INTAKE_ENABLED: "1",
    CRM_WORK_EVENT_PRIVATE_KEY: pem(crmKeys.privateKey),
    WORK_SOURCE_PUBLIC_KEYS_JSON: JSON.stringify({
      [issuer]: pem(sourceKeys.publicKey),
    }),
  });
  await db.query(
    "INSERT INTO users(id,name) VALUES($1,'Fictional source owner')",
    [owner],
  );
  await db.query(
    "INSERT INTO workspaces(id,name) VALUES($1,'Fictional intake')",
    [workspace],
  );
  await db.query(
    "INSERT INTO members(workspace_id,user_id,role) VALUES($1,$2,'owner')",
    [workspace, owner],
  );
  await db.query(
    "INSERT INTO records(id,workspace_id,kind,data) VALUES($1,$2,'projects',$3)",
    [
      project,
      workspace,
      recordSchema.parse({ name: "Intake fixture project" }),
    ],
  );
});
after(async () => {
  globalDb.crmPool = previousPool;
  for (const k of envKeys) {
    if (oldEnv[k] === undefined) delete process.env[k];
    else process.env[k] = oldEnv[k];
  }
  await db?.end();
  if (admin) {
    await admin.query(`DROP SCHEMA ${namespace} CASCADE`);
    await admin.end();
  }
});
type FixtureEvent = {
  expiresAt: number;
  payload: { workItem: Record<string, unknown>; autoStart?: boolean };
  payloadDigest: string;
  [key: string]: unknown;
};
// Capture the real Index 93fd66f producer's immutable envelope. Only the v1.1
// transport fields (eventType/audience/optional autoStart) differ in the positive
// fixture. The work builder, criteria, sourceRef and signer are unchanged files.
async function fixture() {
  let captured: unknown;
  const pilot = createCorrectionPilot({
    crm: {
      kind: "fixture-only",
      createWorkItem(_id: string, define: (id: string) => unknown) {
        return define(randomUUID());
      },
    },
    receiver: {
      kind: "fixture-only",
      async receive(packet: unknown) {
        captured = packet;
        return { runId: randomUUID() };
      },
    },
    publisher: { kind: "fixture-only" },
    privateKey: pem(sourceKeys.privateKey),
    validationTrust: {},
    projectId: project,
    ownerId: owner,
    now: Date.now,
    readTarget: () => ({
      siteId: "news",
      pageUrl: "https://index.bittrees.org/about/news",
      contentRevision: "a".repeat(64),
      sectionIds: ["headline"],
    }),
  });
  await pilot.submit({
    id: randomUUID(),
    site: "news",
    details: "Correct only the fictional supported headline.",
    source: "https://example.test/evidence",
  });
  const legacy = captured as {
    event: Record<string, unknown>;
    signature: string;
    keyId: string;
  };
  const event = structuredClone(legacy.event) as FixtureEvent;
  event.eventType = "work.created";
  event.audience = "https://crm.bittrees.org";
  event.payload.autoStart = false;
  event.payloadDigest = digest(event.payload);
  const packet = sign(event);
  map(packet.event.payload.workItem);
  return { legacy, packet };
}
function map(w: Record<string, unknown>, sourceIssuer = issuer) {
  process.env.WORK_SOURCE_MAPPINGS_JSON = JSON.stringify({
    [sourceIssuer]: {
      [digest(w.sourceRef)]: {
        source: w.source,
        sourceRef: w.sourceRef,
        workspaceId: workspace,
        projectId: project,
        ownerId: owner,
      },
    },
  });
}
function sign(event: FixtureEvent) {
  const signed = signEnvelope(
    "event",
    event,
    pem(sourceKeys.privateKey),
    EVENT_DOMAIN,
  );
  return {
    event: structuredClone(event),
    signature: signed.signature,
    keyId: signed.keyId,
  };
}
function newsFixture() {
  const newsIssuer = "https://news.bittrees.org",
    now = Date.now();
  const ref = {
    kind: "news-briefing",
    cid: "bafy-fictional-news-briefing",
    revision: 3,
    publicationId: randomUUID(),
  };
  const item = {
    version: 1,
    workId: randomUUID(),
    revision: 1,
    source: "news",
    sourceRef: ref,
    title: "Fictional limitations review",
    description: "Investigate only the cited fictional briefing.",
    projectId: project,
    ownerId: owner,
    requiredRole: {
      label: "Editorial reviewer",
      resource: "project:news:role:editorial-reviewer",
      workflowId: "news-editorial-review-v1",
      workflowRevision: 1,
    },
    acceptanceCriteria: [
      {
        id: "human-review",
        statement: "An independent human must review the source evidence.",
        evidenceType: "human-decision",
        required: true,
      },
    ],
    riskClass: "external-write",
    reviewMode: "human",
    priority: "normal",
    status: "assigned",
    evidence: [],
    reviewState: "pending",
    dueAt: null,
    expiresAt: null,
    dependsOn: [],
    parentWorkId: null,
    createdAt: new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
  };
  const payload = { workItem: item, autoStart: false };
  const event: FixtureEvent = {
    version: 1,
    eventId: randomUUID(),
    eventType: "work.created",
    workId: item.workId,
    workRevision: 1,
    occurredAt: new Date(now).toISOString(),
    issuer: newsIssuer,
    audience: "https://crm.bittrees.org",
    payloadDigest: digest(payload),
    payload,
    issuedAt: now,
    expiresAt: now + 3600000,
  };
  process.env.WORK_SOURCE_PUBLIC_KEYS_JSON = JSON.stringify({
    [newsIssuer]: pem(sourceKeys.publicKey),
  });
  map(item, newsIssuer);
  return { packet: sign(event), ref, newsIssuer };
}

function request(
  body: unknown,
  headers: Record<string, string> = {},
  suffix = "",
  method = "POST",
) {
  return new NextRequest(
    "https://crm.bittrees.org/api/integrations/work-items/intake" + suffix,
    {
      method,
      headers: { "content-type": "application/json", ...headers },
      ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
    },
  );
}
async function post(
  body: unknown,
  headers: Record<string, string> = {},
  suffix = "",
) {
  return POST(request(body, headers, suffix));
}
async function state() {
  return (
    await db.query(
      "SELECT (SELECT count(*) FROM records WHERE kind='tasks')::int AS tasks,(SELECT count(*) FROM crm_work_items)::int AS works,(SELECT count(*) FROM crm_work_item_outbox)::int AS outbox,(SELECT count(*) FROM crm_work_source_events)::int AS receipts",
    )
  ).rows[0];
}

test("vendored Index producer/signer is byte-identical to main 93fd66f; source union is strict", () => {
  const base = new URL("./fixtures/index-93fd66f/", import.meta.url),
    manifest = JSON.parse(
      readFileSync(new URL("provenance.json", base), "utf8"),
    );
  assert.ok(manifest.revision.startsWith("93fd66f"));
  for (const [file, hash] of Object.entries(manifest.files))
    assert.equal(
      createHash("sha256")
        .update(readFileSync(new URL(file, base)))
        .digest("hex"),
      hash,
    );
  assert.equal(sourceWorkItem.safeParse({ status: "done" }).success, false);
});
test("source route default-off, bounded, service-only; no cookies, Origin or session fallback", async () => {
  const { packet } = await fixture(),
    before = await state();
  delete process.env.CRM_WORK_SOURCE_INTAKE_ENABLED;
  assert.equal((await post(packet)).status, 404);
  process.env.CRM_WORK_SOURCE_INTAKE_ENABLED = "1";
  for (const headers of [
    { cookie: "crm=pretend-session" },
    { origin: "https://crm.bittrees.org" },
  ] as Record<string, string>[])
    assert.equal((await post(packet, headers)).status, 403);
  assert.equal(
    (await post({}, { authorization: "Bearer arbitrary" })).status,
    403,
  );
  assert.equal((await GET(request(null, {}, "", "GET"))).status, 405);
  assert.equal(
    (await post(packet, {}, "?workspaceId=" + workspace)).status,
    403,
  );
  assert.equal(
    (await post(packet, { "content-encoding": "gzip" })).status,
    415,
  );
  assert.equal((await post("x".repeat(256001))).status, 413);
  assert.deepEqual(await state(), before);
});
test("real Index v1.1 signed input creates exactly revision-1 assigned CRM work and canonical signed outbox", async () => {
  const { legacy, packet } = await fixture(),
    before = await state();
  assert.equal(
    (await post(legacy)).status,
    403,
    "Unchanged old Workflow-directed event cannot bypass CRM audience/type",
  );
  const response = await post(packet);
  assert.equal(response.status, 200, await response.clone().text());
  const result = await response.json();
  assert.equal(result.workItem.workId, packet.event.workId);
  assert.equal(result.workItem.revision, 1);
  assert.equal(result.recordVersion, 1);
  assert.equal(result.workItem.status, "assigned");
  assert.deepEqual(result.workItem.evidence, []);
  assert.equal(result.workItem.reviewState, "pending");
  assert.deepEqual(
    result.workItem.sourceRef,
    packet.event.payload.workItem.sourceRef,
  );
  assert.equal(result.workItem.projectId, project);
  assert.equal(result.workItem.ownerId, owner);
  const task = (
    await db.query("SELECT * FROM records WHERE id=$1", [result.taskId])
  ).rows[0];
  assert.equal(task.version, 1);
  assert.equal(task.data.category, "AI review");
  const out = (
    await db.query(
      "SELECT envelope FROM crm_work_item_outbox WHERE event_id=$1",
      [result.eventId],
    )
  ).rows[0].envelope;
  const verified = verifyWorkEvent(out, pem(crmKeys.publicKey));
  assert.equal(verified.event.issuer, "https://crm.bittrees.org");
  assert.equal(verified.event.audience, "https://workflow.bittrees.org");
  assert.equal(verified.event.eventType, "work.assigned");
  assert.equal(verified.event.workRevision, 1);
  assert.equal(verified.event.payload.autoStart, false);
  assert.deepEqual(verified.event.payload.workItem, result.workItem);
  assert.notEqual(out.event.eventId, packet.event.eventId);
  assert.ok(out.event.expiresAt <= packet.event.expiresAt);
  assert.deepEqual(await state(), {
    tasks: before.tasks + 1,
    works: before.works + 1,
    outbox: before.outbox + 1,
    receipts: before.receipts + 1,
  });
  await assert.rejects(
    db.query(
      "UPDATE records SET data=jsonb_set(data,'{status}','\"done\"') WHERE id=$1",
      [result.taskId],
    ),
    { code: "23514" },
  );
});
test("parallel retries, restart and duplicate work IDs return same original task and event; changed bytes conflict", async () => {
  const { packet } = await fixture(),
    before = await state();
  const replies = await Promise.all(
    Array.from({ length: 4 }, () => post(packet)),
  );
  for (const r of replies) assert.equal(r.status, 200);
  const values = await Promise.all(replies.map((r) => r.json()));
  for (const v of values) assert.deepEqual(v, values[0]);
  const again = sign({ ...packet.event, eventId: randomUUID() });
  assert.deepEqual(await (await post(again)).json(), values[0]);
  for (const event of [
    { ...packet.event, payload: { ...packet.event.payload, autoStart: true } },
    {
      ...packet.event,
      eventId: randomUUID(),
      payload: {
        ...packet.event.payload,
        workItem: { ...packet.event.payload.workItem, title: "Changed work" },
      },
    },
  ]) {
    event.payloadDigest = digest(event.payload);
    assert.equal((await post(sign(event))).status, 409);
  }
  assert.deepEqual(await state(), {
    tasks: before.tasks + 1,
    works: before.works + 1,
    outbox: before.outbox + 1,
    receipts: before.receipts + 2,
  });
});
test("UUID casing does not break exact original-envelope idempotency", async () => {
  const { packet } = await fixture();
  packet.event.workId = String(packet.event.workId).toUpperCase();
  packet.event.payload.workItem.workId = packet.event.workId;
  packet.event.eventId = String(packet.event.eventId).toUpperCase();
  packet.event.payloadDigest = digest(packet.event.payload);
  const original = sign(packet.event),
    first = await post(original);
  assert.equal(first.status, 200, await first.clone().text());
  const value = await first.json();
  assert.deepEqual(await (await post(original)).json(), value);
});
test("unknown issuer/key, CRM source key, tamper, issuer/audience/time/revision and unknown fields deny without writes", async () => {
  const { packet } = await fixture(),
    before = await state(),
    now = Date.now();
  const events = [
    { ...packet.event, issuer: "https://unknown.example" },
    { ...packet.event, audience: "https://workflow.bittrees.org" },
    { ...packet.event, eventType: "work.assigned" },
    { ...packet.event, workRevision: 2 },
    { ...packet.event, issuedAt: now - 900001 },
    { ...packet.event, issuedAt: now + 60000 },
    { ...packet.event, expiresAt: now - 1 },
    { ...packet.event, expiresAt: now + 90000000 },
    { ...packet.event, unexpected: true },
  ];
  for (const event of events)
    assert.equal((await post(sign(event))).status, 403);
  for (const p of [
    { ...packet, keyId: "f".repeat(64) },
    { ...packet, signature: "a".repeat(86) + "==" },
    { ...packet, event: { ...packet.event, workId: randomUUID() } },
    { ...packet, publicKey: pem(sourceKeys.publicKey) },
  ])
    assert.equal((await post(p)).status, 403);
  const trust = process.env.WORK_SOURCE_PUBLIC_KEYS_JSON;
  process.env.WORK_SOURCE_PUBLIC_KEYS_JSON = JSON.stringify({
    [issuer]: pem(crmKeys.publicKey),
  });
  assert.equal(
    (
      await post(
        signEnvelope(
          "event",
          packet.event,
          pem(crmKeys.privateKey),
          EVENT_DOMAIN,
        ),
      )
    ).status,
    403,
  );
  process.env.WORK_SOURCE_PUBLIC_KEYS_JSON = trust;
  assert.deepEqual(await state(), before);
});
test("exact mapping rejects workspace/project/owner/source changes, unknown refs, and revoked owner even on replay", async () => {
  const { packet } = await fixture(),
    before = await state();
  for (const fields of [
    { workspaceId: randomUUID() },
    { projectId: randomUUID() },
    { ownerId: randomUUID() },
    { source: "agent" },
    {
      sourceRef: {
        ...(packet.event.payload.workItem.sourceRef as Record<string, unknown>),
        id: randomUUID(),
      },
    },
  ]) {
    const event = {
      ...packet.event,
      payload: {
        ...packet.event.payload,
        workItem: { ...packet.event.payload.workItem, ...fields },
      },
    };
    event.payloadDigest = digest(event.payload);
    assert.equal((await post(sign(event))).status, 403);
  }
  assert.deepEqual(await state(), before);
  assert.equal((await post(packet)).status, 200);
  process.env.WORK_SOURCE_MAPPINGS_JSON = "{}";
  assert.equal((await post(packet)).status, 403);
  map(packet.event.payload.workItem);
  await db.query(
    "UPDATE members SET role='viewer' WHERE workspace_id=$1 AND user_id=$2",
    [workspace, owner],
  );
  try {
    assert.equal((await post(packet)).status, 403);
  } finally {
    await db.query(
      "UPDATE members SET role='owner' WHERE workspace_id=$1 AND user_id=$2",
      [workspace, owner],
    );
  }
});
test("source cannot assert completion/review/evidence or dilute high-risk review; omitted defaults are CRM-owned", async () => {
  const { packet } = await fixture(),
    before = await state();
  for (const fields of [
    { status: "done" },
    { reviewState: "accepted" },
    { evidence: [{ kind: "completion" }] },
    { reviewMode: "agent-reviewer" },
    { completion: {} },
    { sourceRef: { kind: "arbitrary", id: randomUUID() } },
  ]) {
    const event = {
      ...packet.event,
      payload: {
        ...packet.event.payload,
        workItem: { ...packet.event.payload.workItem, ...fields },
      },
    };
    event.payloadDigest = digest(event.payload);
    assert.equal((await post(sign(event))).status, 403);
  }
  assert.deepEqual(await state(), before);
  const event = structuredClone(packet.event);
  delete event.payload.autoStart;
  for (const key of [
    "revision",
    "status",
    "evidence",
    "reviewState",
    "projectId",
    "ownerId",
  ])
    delete event.payload.workItem[key];
  event.payloadDigest = digest(event.payload);
  const result = await (await post(sign(event))).json();
  assert.equal(result.workItem.status, "assigned");
  assert.equal(result.workItem.revision, 1);
  assert.equal(result.recordVersion, 1);
  assert.deepEqual(result.workItem.evidence, []);
  assert.equal(result.workItem.reviewState, "pending");
});
test("all recognized source refs round-trip; source migration remains explicitly gated", async () => {
  for (const ref of [
    { kind: "task", id: randomUUID(), revision: 3, projectId: project },
    {
      kind: "agent-task",
      id: randomUUID(),
      projectId: project,
      sourceUrl: "https://agent.bittrees.org/fixture",
    },
    {
      kind: "research-contribution",
      id: randomUUID(),
      publicationId: randomUUID(),
    },
  ]) {
    const { packet } = await fixture();
    packet.event.payload.workItem.sourceRef = ref;
    map(packet.event.payload.workItem);
    packet.event.payloadDigest = digest(packet.event.payload);
    const r = await post(sign(packet.event));
    assert.equal(r.status, 200, await r.clone().text());
    assert.deepEqual((await r.json()).workItem.sourceRef, ref);
  }
  const preview = spawnSync(
    process.execPath,
    [
      "--import",
      new URL("../node_modules/tsx/dist/loader.mjs", import.meta.url).pathname,
      "scripts/migrate-work-source.ts",
    ],
    {
      cwd: new URL("..", import.meta.url),
      env: { ...process.env, DATABASE_URL: "invalid-no-database" },
      encoding: "utf8",
    },
  );
  assert.equal(preview.status, 0, preview.stderr);
  assert.equal(JSON.parse(preview.stdout).applied, false);
});
test("News created work retains its exact briefing ref through canonical CRM assignment and idempotent retries", async () => {
  const { packet, ref } = newsFixture(),
    before = await state();
  const accepted = await post(packet);
  assert.equal(accepted.status, 200, await accepted.clone().text());
  const result = await accepted.json();
  assert.equal(result.workItem.source, "news");
  assert.deepEqual(result.workItem.sourceRef, ref);
  assert.equal(result.workItem.revision, 1);
  assert.equal(result.recordVersion, 1);
  assert.equal(result.workItem.status, "assigned");
  assert.deepEqual(result.workItem.evidence, []);
  assert.equal(result.workItem.reviewState, "pending");
  assert.equal(result.workItem.reviewMode, "human");
  assert.equal(result.runId, undefined);
  assert.deepEqual(await (await post(packet)).json(), result);
  assert.deepEqual(
    await (await post(sign({ ...packet.event, eventId: randomUUID() }))).json(),
    result,
  );
  for (const eventId of [packet.event.eventId, randomUUID()]) {
    const changed = {
      ...packet.event,
      eventId,
      payload: {
        ...packet.event.payload,
        workItem: {
          ...packet.event.payload.workItem,
          title: "Changed News work",
        },
      },
    };
    changed.payloadDigest = digest(changed.payload);
    assert.equal((await post(sign(changed))).status, 409);
  }
  const out = (
    await db.query(
      "SELECT envelope FROM crm_work_item_outbox WHERE event_id=$1",
      [result.eventId],
    )
  ).rows[0].envelope;
  const verified = verifyWorkEvent(out, pem(crmKeys.publicKey));
  assert.equal(verified.event.issuer, "https://crm.bittrees.org");
  assert.equal(verified.event.audience, "https://workflow.bittrees.org");
  assert.equal(verified.event.eventType, "work.assigned");
  assert.equal(verified.event.workRevision, 1);
  assert.equal(verified.event.workId, packet.event.workId);
  assert.deepEqual(verified.event.payload.workItem.sourceRef, ref);
  assert.equal(verified.event.payload.autoStart, false);
  assert.notEqual(out.event.eventId, packet.event.eventId);
  assert.deepEqual(await state(), {
    tasks: before.tasks + 1,
    works: before.works + 1,
    outbox: before.outbox + 1,
    receipts: before.receipts + 2,
  });
});
test("News source ref is strict and bounded; wrong CID, source revision, publication or reviewed mapping deny without writes", async () => {
  const { packet, ref } = newsFixture(),
    before = await state();
  assert.equal(
    sourceRef.safeParse({ ...ref, cid: "x".repeat(128) }).success,
    true,
  );
  const changes = [
    { cid: "" },
    { cid: "x".repeat(129) },
    { cid: 123 },
    { cid: "different-briefing" },
    { revision: 0 },
    { revision: -1 },
    { revision: 1.5 },
    { revision: "3" },
    { revision: 4 },
    { publicationId: "not-a-uuid" },
    { publicationId: randomUUID() },
    { id: randomUUID() },
  ];
  for (const change of changes) {
    const event = {
      ...packet.event,
      payload: {
        ...packet.event.payload,
        workItem: {
          ...packet.event.payload.workItem,
          sourceRef: { ...ref, ...change },
        },
      },
    };
    event.payloadDigest = digest(event.payload);
    assert.equal((await post(sign(event))).status, 403, JSON.stringify(change));
  }
  const mapping = process.env.WORK_SOURCE_MAPPINGS_JSON;
  process.env.WORK_SOURCE_MAPPINGS_JSON = "{}";
  assert.equal((await post(packet)).status, 403);
  process.env.WORK_SOURCE_MAPPINGS_JSON = mapping;
  const wrongOwner = {
    ...packet.event,
    payload: {
      ...packet.event.payload,
      workItem: { ...packet.event.payload.workItem, ownerId: randomUUID() },
    },
  };
  wrongOwner.payloadDigest = digest(wrongOwner.payload);
  assert.equal((await post(sign(wrongOwner))).status, 403);
  assert.deepEqual(await state(), before);
});
test("News cannot target Workflow directly, bypass signature/activation or assert completion and evidence", async () => {
  const { packet } = newsFixture(),
    before = await state();
  delete process.env.CRM_WORK_SOURCE_INTAKE_ENABLED;
  try {
    assert.equal((await post(packet)).status, 404);
  } finally {
    process.env.CRM_WORK_SOURCE_INTAKE_ENABLED = "1";
  }
  assert.equal(
    (
      await post(
        sign({ ...packet.event, audience: "https://workflow.bittrees.org" }),
      )
    ).status,
    403,
  );
  assert.equal(
    (await post({ ...packet, signature: "a".repeat(86) + "==" })).status,
    403,
  );
  for (const change of [
    { status: "done" },
    { reviewState: "accepted" },
    { reviewMode: "agent-reviewer" },
    {
      evidence: [
        {
          kind: "completion",
          operationId: randomUUID(),
          digest: "a".repeat(64),
          at: new Date().toISOString(),
          source: "workflow",
        },
      ],
    },
    { completion: { workRevision: 1 } },
  ]) {
    const event = {
      ...packet.event,
      payload: {
        ...packet.event.payload,
        workItem: { ...packet.event.payload.workItem, ...change },
      },
    };
    event.payloadDigest = digest(event.payload);
    assert.equal((await post(sign(event))).status, 403);
  }
  assert.deepEqual(await state(), before);
});
