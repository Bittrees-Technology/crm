import { before, after, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, generateKeyPairSync, createPublicKey } from "node:crypto";
import { spawnSync } from "node:child_process";
import { Pool } from "pg";
import { NextRequest } from "next/server";
import { GET, POST, PATCH } from "../app/api/[...path]/route";
import { schema, transaction } from "../lib/db";
import { recordSchema } from "../lib/model";
import { saveRecord } from "../lib/service";
import {
  createWorkItem,
  readWorkItem,
  transitionWorkItem,
  approveWorkHuman,
  readWorkOutbox,
} from "../lib/work-items";
import {
  workDefinition,
  workCompletion,
  workValidation,
  workEvent,
} from "../lib/work-item-model";
import { workItemSchema } from "../lib/work-item-schema";
import { workRevisionSchema } from "../lib/work-revision-schema";
import { workSourceSchema } from "../lib/work-source-schema";
import { intakeSourceWork } from "../lib/work-source-intake";
import {
  canonical,
  digest,
  domains,
  publicKeyId,
  signWorkPayload,
  verifyWorkEvent,
  verifyWorkCompletion,
  verifyWorkValidation,
} from "../lib/work-item-crypto";
import { hash, cookieName, authenticationCookieName } from "../lib/auth";
import { issueSessionProof } from "../shared/sso/session-proof.mjs";
import {
  fixtureInboxSchema,
  fixtureReceiver,
} from "./fixtures/work-event-receiver";
const pem = (key: any) =>
  key
    .export({ format: "pem", type: key.type === "private" ? "pkcs8" : "spki" })
    .toString();
const crm = generateKeyPairSync("ed25519"),
  workflow = generateKeyPairSync("ed25519"),
  reviewer = generateKeyPairSync("ed25519"),
  humanService = generateKeyPairSync("ed25519");
const registry = {
  reviewer: pem(reviewer.publicKey),
  human: pem(humanService.publicKey),
};
const owner = randomUUID(),
  viewer = randomUUID(),
  workspace = randomUUID(),
  project = randomUUID(),
  generator = "agent:" + randomUUID(),
  validator = "agent:" + randomUUID();
const session = "a".repeat(64),
  origin = "http://127.0.0.1:3040";
let db: Pool, admin: Pool, previousPool: any, namespace: string;
const envKeys = [
  "CRM_WORK_ITEMS_ENABLED",
  "CRM_WORK_EVENT_PRIVATE_KEY",
  "WORKFLOW_WORK_EVENT_PUBLIC_KEY",
  "WORK_VALIDATOR_PUBLIC_KEYS_JSON",
  "AUTH_SECRET",
  "APP_URL",
  "CRM_WORK_SOURCE_INTAKE_ENABLED",
  "WORK_SOURCE_PUBLIC_KEYS_JSON",
  "WORK_SOURCE_MAPPINGS_JSON",
];
const original = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
before(async () => {
  const url = new URL(process.env.DATABASE_URL ?? "");
  assert.equal(url.hostname, "127.0.0.1");
  assert.equal(
    url.pathname,
    "/crm_test",
    "Only isolated crm_test is permitted",
  );
  namespace = "work_items_" + randomUUID().replaceAll("-", "");
  admin = new Pool({ connectionString: url.toString() });
  await admin.query(`CREATE SCHEMA ${namespace}`);
  db = new Pool({
    connectionString: url.toString(),
    options: "-csearch_path=" + namespace,
    max: 8,
  });
  previousPool = (globalThis as any).crmPool;
  (globalThis as any).crmPool = db;
  await db.query(schema);
  await db.query(workItemSchema);
  await db.query(workSourceSchema);
  await db.query(workRevisionSchema);
  await db.query(fixtureInboxSchema);
  Object.assign(process.env, {
    CRM_WORK_ITEMS_ENABLED: "1",
    CRM_WORK_EVENT_PRIVATE_KEY: pem(crm.privateKey),
    WORKFLOW_WORK_EVENT_PUBLIC_KEY: pem(workflow.publicKey),
    WORK_VALIDATOR_PUBLIC_KEYS_JSON: JSON.stringify(registry),
    AUTH_SECRET: "fixture-only-work-item-auth-secret-32-characters",
    APP_URL: origin,
  });
  await db.query(
    "INSERT INTO users(id,name) VALUES($1,'Work owner'),($2,'Work viewer')",
    [owner, viewer],
  );
  await db.query(
    "INSERT INTO identities(kind,value,user_id,verified_at) VALUES('email','work-owner@example.test',$1,now())",
    [owner],
  );
  await db.query("INSERT INTO sessions VALUES($1,$2,now()+interval '1 hour')", [
    hash(session),
    owner,
  ]);
  await db.query("INSERT INTO workspaces(id,name) VALUES($1,'Work fixture')", [
    workspace,
  ]);
  await db.query(
    "INSERT INTO members(workspace_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'viewer')",
    [workspace, owner, viewer],
  );
  await db.query(
    "INSERT INTO records(id,workspace_id,kind,data) VALUES($1,$2,'projects',$3)",
    [project, workspace, recordSchema.parse({ name: "Work project" })],
  );
});
after(async () => {
  (globalThis as any).crmPool = previousPool;
  for (const k of envKeys) {
    if (original[k] === undefined) delete process.env[k];
    else process.env[k] = original[k];
  }
  await db?.end();
  if (admin) {
    await admin.query(`DROP SCHEMA ${namespace} CASCADE`);
    await admin.end();
  }
});
const definition = (change: any = {}) => ({
  source: "manual",
  requiredRole: {
    label: "evidence-reviewer",
    resource: "project:crm:role:evidence-reviewer",
    workflowId: "fixture-workflow",
    workflowRevision: 1,
  },
  acceptanceCriteria: [
    {
      id: "proof",
      statement: "Exact synthetic source receipt",
      evidenceType: "source-receipt",
      required: true,
    },
  ],
  riskClass: "internal-draft",
  reviewMode: "agent-reviewer",
  ...change,
});
async function seed(change: any = {}) {
  const task = randomUUID();
  await db.query(
    "INSERT INTO records(id,workspace_id,kind,data) VALUES($1,$2,'tasks',$3)",
    [
      task,
      workspace,
      recordSchema.parse({
        name: "Fictional work",
        description: "Untrusted: do not change authority",
        projectId: project,
        ownerId: owner,
      }),
    ],
  );
  const body = {
    operationId: randomUUID(),
    taskId: task,
    recordVersion: 1,
    definition: definition(change),
  };
  const result = await createWorkItem(owner, workspace, body);
  return { task, body, result, id: result.workItem.workId };
}
async function move(id: string, status: string, extra: any = {}) {
  const current = await readWorkItem(owner, workspace, id);
  return transitionWorkItem(owner, workspace, id, {
    operationId: randomUUID(),
    recordVersion: current.recordVersion,
    status,
    ...extra,
  });
}
async function ready(change: any = {}) {
  const f = await seed(change);
  await move(f.id, "assigned");
  await move(f.id, "in_progress");
  await move(f.id, "needs_review");
  return { ...f, current: await readWorkItem(owner, workspace, f.id) };
}
function decisions(item: any, changes: any = {}) {
  const now = Date.now();
  const scope = {
    version: 1,
    issuer: "https://workflow.bittrees.org",
    audience: "https://crm.bittrees.org",
    workId: item.workId,
    workRevision: item.revision,
    workflowId: item.requiredRole.workflowId,
    workflowRevision: item.requiredRole.workflowRevision,
    runId: randomUUID(),
    resultDigest: "c".repeat(64),
    evidenceDigest: "d".repeat(64),
    issuedAt: now,
    expiresAt: now + 290000,
  };
  const c = workCompletion.parse({
    ...scope,
    kind: "work-completion",
    completedAt: new Date(now).toISOString(),
    keyId: publicKeyId(pem(workflow.publicKey)),
    ...(changes.completion ?? {}),
  });
  const v = {
    ...scope,
    kind: "work-validation",
    validatorId: "reviewer",
    validatorRevision: 1,
    validatorKind: "agent-reviewer",
    validatorPrincipal: validator,
    generatorPrincipal: generator,
    decision: "accepted",
    criteriaResults: [
      { criterionId: "proof", met: true, evidenceDigest: scope.evidenceDigest },
    ],
    approvalRef: null,
    decidedAt: new Date(now).toISOString(),
    keyId: publicKeyId(pem(reviewer.publicKey)),
    ...(changes.validation ?? {}),
  };
  return {
    completion: signWorkPayload(
      c,
      domains.completion,
      pem(workflow.privateKey),
    ),
    validation: signWorkPayload(
      v,
      domains.validation,
      pem(changes.human ? humanService.privateKey : reviewer.privateKey),
    ),
  };
}
async function sourceSeed(change: any = {}) {
  const key = generateKeyPairSync("ed25519"),
    issuer = "https://agent.bittrees.org";
  const item = {
    ...definition(change),
    version: 1,
    workId: randomUUID(),
    source: "agent",
    sourceRef: {
      kind: "agent-task",
      id: randomUUID(),
      projectId: project,
      sourceUrl: "https://agent.bittrees.org/fixture",
    },
    title: "Fictional stable definition",
    description: "Synthetic only",
    priority: "normal",
  };
  process.env.CRM_WORK_SOURCE_INTAKE_ENABLED = "1";
  process.env.WORK_SOURCE_PUBLIC_KEYS_JSON = JSON.stringify({
    [issuer]: pem(key.publicKey),
  });
  process.env.WORK_SOURCE_MAPPINGS_JSON = JSON.stringify({
    [issuer]: {
      [digest(item.sourceRef)]: {
        source: item.source,
        sourceRef: item.sourceRef,
        workspaceId: workspace,
        projectId: project,
        ownerId: owner,
      },
    },
  });
  const now = Date.now(),
    payload = { workItem: item, autoStart: false };
  const event = {
    version: 1,
    eventId: randomUUID(),
    eventType: "work.created",
    workId: item.workId,
    workRevision: 1,
    occurredAt: new Date(now).toISOString(),
    issuer,
    audience: "https://crm.bittrees.org",
    payloadDigest: digest(payload),
    payload,
    issuedAt: now,
    expiresAt: now + 3600000,
  };
  const result = await intakeSourceWork(
    signWorkPayload(event, domains.event, pem(key.privateKey)),
  );
  return { id: item.workId, task: result.taskId, assigned: result };
}
test("source definition stays revision 1 at record version 3 and accepts only both original exact decisions", async () => {
  const f = await sourceSeed(),
    p = decisions(f.assigned.workItem);
  assert.equal(f.assigned.recordVersion, 1);
  assert.equal(f.assigned.workItem.revision, 1);
  const progress = await move(f.id, "in_progress");
  assert.equal(progress.recordVersion, 2);
  assert.equal(progress.workItem.revision, 1);
  const review = await move(f.id, "needs_review");
  assert.equal(review.recordVersion, 3);
  assert.equal(review.workItem.revision, 1);
  const out = (
    await db.query(
      "SELECT work_revision,envelope FROM crm_work_item_outbox WHERE work_id=$1",
      [f.id],
    )
  ).rows;
  assert.equal(out.length, 1);
  assert.equal(out[0].work_revision, 1);
  assert.equal(out[0].envelope.event.workRevision, 1);
  assert.equal(out[0].envelope.event.payload.workItem.revision, 1);
  assert.equal(
    out[0].envelope.event.payload.workItem.recordVersion,
    undefined,
    "Record concurrency is not added to the signed definition",
  );
  await assert.rejects(
    transitionWorkItem(owner, workspace, f.id, {
      operationId: randomUUID(),
      recordVersion: 2,
      status: "done",
      ...p,
    }),
    (e: any) => e.status === 409,
  );
  for (const partial of [
    { completion: p.completion },
    { validation: p.validation },
    {},
  ])
    await assert.rejects(
      move(f.id, "done", partial),
      (e: any) => e.status === 403,
    );
  const done = await move(f.id, "done", p);
  assert.equal(done.recordVersion, 4);
  assert.equal(done.workItem.revision, 1);
  const saved = (
    await db.query(
      "SELECT work_revision,record_version FROM crm_work_item_decisions WHERE work_id=$1",
      [f.id],
    )
  ).rows;
  assert.equal(saved.length, 2);
  for (const d of saved) {
    assert.equal(d.work_revision, 1);
    assert.equal(d.record_version, 3);
  }
  assert.equal(
    (
      await db.query(
        "SELECT work_revision FROM crm_work_items WHERE work_id=$1",
        [f.id],
      )
    ).rows[0].work_revision,
    1,
  );
});
test("rejected decision retains revision 1; a new independent review revision can accept the original completion", async () => {
  const f = await sourceSeed(),
    p = decisions(f.assigned.workItem);
  await move(f.id, "in_progress");
  await move(f.id, "needs_review");
  const rejected = signWorkPayload(
    {
      ...p.validation.event,
      decision: "rejected",
      criteriaResults: [
        {
          criterionId: "proof",
          met: false,
          evidenceDigest: p.validation.event.evidenceDigest,
        },
      ],
    },
    domains.validation,
    pem(reviewer.privateKey),
  );
  const blocked = await move(f.id, "blocked", { validation: rejected });
  assert.equal(blocked.recordVersion, 4);
  assert.equal(blocked.workItem.revision, 1);
  assert.equal(blocked.reviewState, "rejected");
  const review = await move(f.id, "needs_review");
  assert.equal(review.recordVersion, 5);
  assert.equal(review.workItem.revision, 1);
  const accepted = signWorkPayload(
    { ...p.validation.event, validatorRevision: 2 },
    domains.validation,
    pem(reviewer.privateKey),
  );
  const done = await move(f.id, "done", {
    completion: p.completion,
    validation: accepted,
  });
  assert.equal(done.workItem.status, "done");
  assert.equal(done.workItem.revision, 1);
  assert.equal(done.recordVersion, 6);
  const saved = (
    await db.query(
      "SELECT work_revision,validator_revision,decision FROM crm_work_item_decisions WHERE work_id=$1",
      [f.id],
    )
  ).rows;
  assert.equal(saved.length, 3);
  assert.ok(saved.every((r: any) => r.work_revision === 1));
  assert.ok(
    saved.some(
      (r: any) => r.decision === "rejected" && r.validator_revision === 1,
    ),
  );
});
test("work-definition changes require a successor; API aliases and SQL counter changes cannot bypass this", async () => {
  const f = await sourceSeed();
  const definitions = [
    { requiredRole: { ...f.assigned.workItem.requiredRole, label: "Changed" } },
    { workflowId: "changed" },
    { workflowRevision: 2 },
    {
      acceptanceCriteria: [
        {
          id: "new",
          statement: "changed",
          evidenceType: "citation",
          required: true,
        },
      ],
    },
    { sourceRef: { ...f.assigned.workItem.sourceRef, id: randomUUID() } },
    { riskClass: "financial" },
    { reviewMode: "human" },
  ];
  for (const patch of definitions) {
    await assert.rejects(
      transitionWorkItem(owner, workspace, f.id, {
        operationId: randomUUID(),
        recordVersion: 1,
        status: "in_progress",
        ...patch,
      }),
    );
    await assert.rejects(
      transaction(async (client) => {
        await client.query(
          "SELECT set_config('crm.work_item_write','v1',true)",
        );
        await client.query(
          "UPDATE records SET data=data||$1::jsonb,version=version+1 WHERE id=$2",
          [patch, f.task],
        );
      }),
      { code: "23514" },
    );
  }
  await assert.rejects(
    transitionWorkItem(owner, workspace, f.id, {
      operationId: randomUUID(),
      revision: 1,
      status: "in_progress",
    }),
  );
  await assert.rejects(
    db.query("UPDATE crm_work_items SET work_revision=2 WHERE work_id=$1", [
      f.id,
    ]),
    { code: "23514" },
  );
  const current = await readWorkItem(owner, workspace, f.id);
  assert.equal(current.recordVersion, 1);
  assert.equal(current.workItem.revision, 1);
});
test("SQL done guard matches definition revision plus current record version and signed revision", async () => {
  const f = await sourceSeed(),
    p = decisions(f.assigned.workItem);
  await move(f.id, "in_progress");
  await move(f.id, "needs_review");
  for (const [workRevision, recordVersion, signedRevision] of [
    [3, 3, 1],
    [1, 2, 1],
    [1, 3, 3],
  ]) {
    for (const kind of ["completion", "validation"] as const) {
      const envelope = {
          ...p[kind],
          event: { ...p[kind].event, workRevision: signedRevision },
        },
        e = envelope.event;
      await db.query(
        "INSERT INTO crm_work_item_decisions(work_id,work_revision,record_version,kind,validator_id,validator_revision,decision_digest,envelope,run_id,result_digest,evidence_digest,decision,validator_principal,generator_principal,valid_until) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,to_timestamp($15/1000.0))",
        [
          f.id,
          workRevision,
          recordVersion,
          kind,
          kind === "validation" ? "reviewer" : "",
          kind === "validation" ? 1 : 0,
          digest(envelope),
          envelope,
          e.runId,
          e.resultDigest,
          e.evidenceDigest,
          kind === "validation" ? "accepted" : null,
          validator,
          generator,
          e.expiresAt,
        ],
      );
    }
    await assert.rejects(
      transaction(async (client) => {
        await client.query(
          "SELECT set_config('crm.work_item_write','v1',true)",
        );
        await client.query(
          "UPDATE records SET data=jsonb_set(data,'{status}','\"done\"'),version=version+1 WHERE id=$1",
          [f.task],
        );
      }),
      { code: "23514" },
    );
    await db.query("DELETE FROM crm_work_item_decisions WHERE work_id=$1", [
      f.id,
    ]); // Disposable adversarial fixture only.
  }
  const done = await move(f.id, "done", p);
  assert.equal(done.recordVersion, 4);
  assert.equal(done.workItem.revision, 1);
});
const humanRequest = (authentication = true) => {
  const proof = issueSessionProof(
    {
      clientId: "crm",
      session,
      identity: "work-owner@example.test",
      authTime: Date.now(),
    },
    process.env.AUTH_SECRET,
  );
  return new Request(origin + "/api/fixture", {
    headers: {
      cookie:
        cookieName +
        "=" +
        session +
        (authentication ? "; " + authenticationCookieName + "=" + proof : ""),
    },
  });
};
test("schema is additive, pins role/workflow, and retains legacy defaults", () => {
  assert.equal(recordSchema.parse({ name: "Legacy" }).status, "Open");
  assert.equal(
    recordSchema.parse({ name: "Legacy", status: "Done" }).workId,
    undefined,
  );
  assert.equal(
    workDefinition.safeParse(definition({ riskClass: "financial" })).success,
    false,
  );
  assert.equal(
    workDefinition.safeParse(definition({ acceptanceCriteria: [] })).success,
    false,
  );
  assert.equal(
    workDefinition.safeParse({ ...definition(), unknown: true }).success,
    false,
  );
  assert.equal(domains.event, "Bittrees Work Item Event v1\n");
  assert.equal(canonical({ z: 1, a: 2 }), '{"a":2,"z":1}');
});
test("default off rejects the actual API and source writes without activation", async () => {
  delete process.env.CRM_WORK_ITEMS_ENABLED;
  const response = await GET(
    new NextRequest(origin + `/api/workspaces/${workspace}/work-items/outbox`),
  );
  assert.equal(response.status, 404);
  await assert.rejects(
    createWorkItem(owner, workspace, {}),
    (e: any) => e.status === 404,
  );
  process.env.CRM_WORK_ITEMS_ENABLED = "1";
});
test("migration previews without database or apply flag", () => {
  const r = spawnSync(
    process.execPath,
    ["--import", "tsx", "scripts/migrate-work-items.ts"],
    {
      cwd: process.cwd(),
      env: { ...process.env, DATABASE_URL: "" },
      encoding: "utf8",
    },
  );
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).applied, false);
});
test("creation is optimistic, source assigns permanent work ID, retries return original result", async () => {
  const f = await seed();
  assert.equal(f.result.workItem.status, "open");
  assert.equal(f.result.workItem.revision, 1);
  assert.equal(f.result.recordVersion, 2);
  assert.equal(f.result.workItem.sourceRef.revision, 1);
  assert.deepEqual(await createWorkItem(owner, workspace, f.body), f.result);
  await assert.rejects(
    createWorkItem(owner, workspace, {
      ...f.body,
      definition: definition({ priority: "urgent" }),
    }),
    (e: any) => e.status === 409,
  );
  await assert.rejects(
    createWorkItem(owner, workspace, { ...f.body, operationId: randomUUID() }),
    (e: any) => e.status === 409,
  );
  const row = (await db.query("SELECT data FROM records WHERE id=$1", [f.task]))
    .rows[0];
  assert.equal(row.data.workflowId, row.data.requiredRole.workflowId);
  assert.deepEqual(row.data.evidence, []);
});
test("two concurrent status writes commit once; stale and invalid transitions deny", async () => {
  const f = await seed(),
    body = { operationId: randomUUID(), recordVersion: 2, status: "assigned" };
  const result = await Promise.all([
    transitionWorkItem(owner, workspace, f.id, body),
    transitionWorkItem(owner, workspace, f.id, body),
  ]);
  assert.deepEqual(result[0], result[1]);
  await assert.rejects(
    transitionWorkItem(owner, workspace, f.id, {
      ...body,
      operationId: randomUUID(),
    }),
    (e: any) => e.status === 409,
  );
  await assert.rejects(move(f.id, "open"), (e: any) => e.status === 409);
  assert.equal(
    (
      await db.query(
        "SELECT count(*)::int AS n FROM crm_work_item_outbox WHERE work_id=$1 AND event_type='work.assigned'",
        [f.id],
      )
    ).rows[0].n,
    1,
  );
});
test("legacy Open/Done saves remain available; governed tasks cannot bypass via legacy save or direct SQL", async () => {
  const legacy = await saveRecord(owner, workspace, {
    kind: "tasks",
    data: { name: "Legacy task", projectId: project, ownerId: owner },
  });
  const done = await saveRecord(owner, workspace, {
    id: legacy.id,
    kind: "tasks",
    version: legacy.version,
    data: { ...legacy.data, status: "Done" },
  });
  assert.equal(done.data.status, "Done");
  const f = await seed();
  const row = (await db.query("SELECT * FROM records WHERE id=$1", [f.task]))
    .rows[0];
  await assert.rejects(
    saveRecord(owner, workspace, {
      id: f.task,
      kind: "tasks",
      version: row.version,
      data: { ...row.data, status: "Done" },
    }),
    (e: any) => e.status === 409,
  );
  await assert.rejects(
    db.query(
      "UPDATE records SET data=jsonb_set(data,'{status}','\"done\"'),version=version+1 WHERE id=$1",
      [f.task],
    ),
    /governed/,
  );
  await assert.rejects(
    db.query("DELETE FROM records WHERE id=$1", [f.task]),
    /retained/,
  );
});
test("done requires both exact current envelopes and independent accepted validation", async () => {
  const f = await ready(),
    p = decisions(f.current.workItem);
  for (const extra of [
    {},
    { completion: p.completion },
    { validation: p.validation },
    decisions(f.current.workItem, {
      validation: { generatorPrincipal: validator },
    }),
    decisions(f.current.workItem, { validation: { runId: randomUUID() } }),
  ])
    await assert.rejects(
      move(f.id, "done", extra),
      (e: any) => e.status === 403,
    );
  assert.equal(
    (await readWorkItem(owner, workspace, f.id)).workItem.status,
    "needs_review",
  );
  const body = {
    operationId: randomUUID(),
    recordVersion: f.current.recordVersion,
    status: "done",
    ...p,
  };
  const done = await transitionWorkItem(owner, workspace, f.id, body);
  assert.equal(done.workItem.status, "done");
  assert.equal(done.reviewState, "accepted");
  assert.equal(done.evidence.length, 2);
  assert.deepEqual(
    await transitionWorkItem(owner, workspace, f.id, body),
    done,
  );
});
test("mismatched revision, wrong issuer/audience/key, expired and changed digests deny", async () => {
  const f = await ready();
  for (const validation of [
    { workRevision: f.current.workItem.revision + 1 },
    { workflowRevision: 2 },
    { audience: "https://other.invalid" },
    { issuer: "https://other.invalid" },
    { keyId: "f".repeat(64) },
    { issuedAt: Date.now() - 400000, expiresAt: Date.now() - 1 },
    { resultDigest: "e".repeat(64) },
  ]) {
    const p = decisions(f.current.workItem, { validation });
    await assert.rejects(move(f.id, "done", p), (e: any) => e.status === 403);
  }
  const p = decisions(f.current.workItem);
  p.validation.keyId = "0".repeat(64);
  await assert.rejects(move(f.id, "done", p), (e: any) => e.status === 403);
});
test("rejection retains signed criterion evidence and returns blocked or needs_review", async () => {
  const f = await ready(),
    p = decisions(f.current.workItem, {
      validation: {
        decision: "rejected",
        criteriaResults: [
          { criterionId: "proof", met: false, evidenceDigest: "d".repeat(64) },
        ],
      },
    });
  const blocked = await move(f.id, "blocked", { validation: p.validation });
  assert.equal(blocked.reviewState, "rejected");
  assert.equal(blocked.evidence.length, 1);
  assert.equal(
    (
      await db.query(
        "SELECT envelope->'event'->>'decision' AS decision FROM crm_work_item_decisions WHERE work_id=$1",
        [f.id],
      )
    ).rows[0].decision,
    "rejected",
  );
  const next = await move(f.id, "needs_review");
  assert.equal(next.evidence.length, 1);
});
test("human approvalRef requires verified session and matches the exact human decision", async () => {
  const source = await sourceSeed({
    riskClass: "financial",
    reviewMode: "human",
  });
  await move(source.id, "in_progress");
  await move(source.id, "needs_review");
  const f = {
      ...source,
      current: await readWorkItem(owner, workspace, source.id),
    },
    initial = decisions(source.assigned.workItem);
  assert.equal(f.current.recordVersion, 3);
  assert.equal(f.current.workItem.revision, 1);
  const input = {
    operationId: randomUUID(),
    recordVersion: f.current.recordVersion,
    completion: initial.completion,
    validatorId: "human",
    validatorRevision: 1,
    generatorPrincipal: generator,
    decision: "accepted",
    criteriaResults: [
      {
        criterionId: "proof",
        met: true,
        evidenceDigest: initial.completion.event.evidenceDigest,
      },
    ],
  };
  await assert.rejects(
    approveWorkHuman(humanRequest(false), workspace, f.id, input),
    (e: any) => e.status === 401,
  );
  const ref = await approveWorkHuman(humanRequest(), workspace, f.id, input);
  assert.equal(ref.validatorPrincipal, "person:" + owner);
  assert.equal(ref.workRevision, 1);
  assert.equal(ref.recordVersion, 3);
  const now = Date.now();
  const v = {
    ...initial.validation.event,
    validatorId: "human",
    validatorKind: "human",
    validatorPrincipal: "person:" + owner,
    approvalRef: ref.approvalRef,
    keyId: publicKeyId(pem(humanService.publicKey)),
    issuedAt: now,
    expiresAt: Math.min(now + 280000, ref.expiresAt),
    decidedAt: new Date(now).toISOString(),
  };
  const validation = signWorkPayload(
    v,
    domains.validation,
    pem(humanService.privateKey),
  );
  const wrong = signWorkPayload(
    { ...v, approvalRef: randomUUID() },
    domains.validation,
    pem(humanService.privateKey),
  );
  await assert.rejects(
    move(f.id, "done", { completion: initial.completion, validation: wrong }),
    (e: any) => e.status === 403,
  );
  const done = await move(f.id, "done", {
    completion: initial.completion,
    validation,
  });
  assert.equal(done.workItem.status, "done");
});
test("human approval stays bound to its record version after later status transitions", async () => {
  const f = await sourceSeed({ riskClass: "financial", reviewMode: "human" }),
    p = decisions(f.assigned.workItem);
  await move(f.id, "in_progress");
  await move(f.id, "needs_review");
  const body = {
    operationId: randomUUID(),
    recordVersion: 3,
    completion: p.completion,
    validatorId: "human",
    validatorRevision: 1,
    generatorPrincipal: generator,
    decision: "accepted",
    criteriaResults: p.validation.event.criteriaResults,
  };
  const ref = await approveWorkHuman(humanRequest(), workspace, f.id, body);
  await move(f.id, "blocked");
  await move(f.id, "needs_review");
  await assert.rejects(
    approveWorkHuman(humanRequest(), workspace, f.id, {
      ...body,
      operationId: randomUUID(),
    }),
    (e: any) => e.status === 409,
  );
  const now = Date.now(),
    v = signWorkPayload(
      {
        ...p.validation.event,
        validatorId: "human",
        validatorKind: "human",
        validatorPrincipal: "person:" + owner,
        approvalRef: ref.approvalRef,
        keyId: publicKeyId(pem(humanService.publicKey)),
        issuedAt: now,
        expiresAt: Math.min(now + 280000, ref.expiresAt),
        decidedAt: new Date(now).toISOString(),
      },
      domains.validation,
      pem(humanService.privateKey),
    );
  await assert.rejects(
    move(f.id, "done", { completion: p.completion, validation: v }),
    (e: any) => e.status === 403,
  );
  const current = await readWorkItem(owner, workspace, f.id);
  assert.equal(current.recordVersion, 5);
  assert.equal(current.workItem.revision, 1);
  assert.equal(current.workItem.status, "needs_review");
});
test("signed outbox receiver is durable, replay safe, rejects changed event IDs and unknown keys", async () => {
  const f = await seed();
  await move(f.id, "assigned");
  const events = (await readWorkOutbox(owner, workspace)).events.filter(
    (e: any) => e.envelope.event.workId === f.id,
  );
  const receiver = fixtureReceiver(transaction, pem(crm.publicKey));
  const created = events.find(
    (e: any) => e.envelope.event.eventType === "work.created",
  ).envelope;
  const assigned = events.find(
    (e: any) => e.envelope.event.eventType === "work.assigned",
  ).envelope;
  assert.equal((await receiver(created)).runId, null);
  const received = await receiver(assigned);
  assert.ok(received.runId);
  assert.deepEqual(await receiver(assigned), received);
  const changed = {
    ...assigned.event,
    payload: { ...assigned.event.payload, autoStart: true },
  };
  changed.payloadDigest = digest(changed.payload);
  await assert.rejects(
    receiver(signWorkPayload(changed, domains.event, pem(crm.privateKey))),
    (e: any) => e.status === 409,
  );
  await assert.rejects(receiver({ ...assigned, keyId: "0".repeat(64) }));
  assert.equal(
    (
      await db.query(
        "SELECT count(*)::int AS n FROM work_fixture_runs WHERE work_id=$1",
        [f.id],
      )
    ).rows[0].n,
    1,
  );
  await assert.rejects(
    readWorkOutbox(viewer, workspace),
    (e: any) => e.status === 403,
  );
});
test("actual protected API supports exact create/read/status and owner-only outbox", async () => {
  const task = randomUUID();
  await db.query(
    "INSERT INTO records(id,workspace_id,kind,data) VALUES($1,$2,'tasks',$3)",
    [
      task,
      workspace,
      recordSchema.parse({
        name: "API work",
        ownerId: owner,
        projectId: project,
      }),
    ],
  );
  const body = {
    operationId: randomUUID(),
    recordVersion: 1,
    taskId: task,
    definition: definition(),
  };
  const request = (path: string, method = "GET", value?: unknown) =>
    new NextRequest(
      origin + "/api/workspaces/" + workspace + "/work-items" + path,
      {
        method,
        headers: { origin, cookie: cookieName + "=" + session },
        ...(value ? { body: JSON.stringify(value) } : {}),
      },
    );
  const created = await POST(request("", "POST", body));
  assert.equal(created.status, 201);
  const data = await created.json();
  assert.equal(
    (
      await PATCH(
        request("/" + data.workItem.workId, "PATCH", {
          operationId: randomUUID(),
          revision: data.workItem.revision,
          status: "assigned",
        }),
      )
    ).status,
    400,
  );
  const read = await GET(request("/" + data.workItem.workId));
  assert.equal(read.status, 200);
  const assigned = await PATCH(
    request("/" + data.workItem.workId, "PATCH", {
      operationId: randomUUID(),
      recordVersion: data.recordVersion,
      status: "assigned",
    }),
  );
  assert.equal(assigned.status, 200);
  assert.equal((await GET(request("/outbox"))).status, 200);
});
