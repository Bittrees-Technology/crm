import { before, after, test } from "node:test";
import assert from "node:assert/strict";

import { randomUUID, generateKeyPairSync, sign } from "node:crypto";
import { Pool } from "pg";
import { pool, schema } from "../lib/db";

import { workflowAssignmentSchema } from "../lib/workflow-assignment-schema.mjs";
import {
  changeTaskConsent,
  reviewTaskConsents,
} from "../lib/workflow-task-consent";

import {
  workflowAssignmentAuthority,
  assignmentDigest,
} from "../lib/workflow-assignment-transport.mjs";
import { decisionMessage } from "../lib/source-handoff/roles-proof.mjs";
import { crmResultLeaseMessage } from "../lib/crm-result-lease-contract.mjs";
import { hash } from "../lib/auth";
import { recordSchema } from "../lib/model";

import {
  verifyEd25519,
  canonical,
} from "../lib/source-handoff/roles-proof.mjs";
const roles = generateKeyPairSync("ed25519"),
  workflow = generateKeyPairSync("ed25519"),
  crm = generateKeyPairSync("ed25519");
const pem = (key: any) =>
  key
    .export({ format: "pem", type: key.type === "private" ? "pkcs8" : "spki" })
    .toString();
const isolated = "workflow_note_" + randomUUID().replaceAll("-", "");
let admin: Pool | undefined, sourcePool: Pool | undefined;
const originalUrl = process.env.DATABASE_URL;
const originalLeads = process.env.CRM_LEADS_ENABLED;
before(async () => {
  const url = new URL(originalUrl!);
  assert.equal(url.protocol, "postgresql:");
  assert.ok(["127.0.0.1", "localhost"].includes(url.hostname));
  assert.equal(url.pathname, "/crm_test");
  assert.equal(url.search, "");
  admin = new Pool({ connectionString: url.href });
  await admin.query("CREATE SCHEMA " + isolated);
  url.searchParams.set("options", "-csearch_path=" + isolated);
  url.searchParams.set("application_name", isolated);
  process.env.DATABASE_URL = url.href;
  process.env.CRM_LEADS_ENABLED = "true";
  sourcePool = pool();
  await sourcePool.query(schema);
  await sourcePool.query(workflowAssignmentSchema);
});
after(async () => {
  await sourcePool?.end();
  if (admin) {
    await admin.query("DROP SCHEMA IF EXISTS " + isolated + " CASCADE");
    await admin.end();
  }
  if (originalUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalUrl;
  if (originalLeads === undefined) delete process.env.CRM_LEADS_ENABLED;
  else process.env.CRM_LEADS_ENABLED = originalLeads;
});
async function fixture(completeTask = false) {
  const now = Date.now(),
    owner = randomUUID(),
    workspace = randomUUID(),
    project = randomUUID(),
    task = randomUUID(),
    dataset = randomUUID(),
    bearer =
      randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", "");
  await pool().query("INSERT INTO users(id,name) VALUES($1,$2)", [
    owner,
    "Synthetic source owner",
  ]);
  await pool().query("INSERT INTO workspaces(id,name) VALUES($1,$2)", [
    workspace,
    "Synthetic source workspace",
  ]);
  await pool().query("INSERT INTO members VALUES($1,$2,'owner',NULL)", [
    workspace,
    owner,
  ]);
  const taskData = recordSchema.parse({
    name: "Assigned local review",
    description: "Supplied synthetic instruction",
    projectId: project,
    ownerId: owner,
    category: "AI review",
    status: "Open",
    dueDate: "2026-12-01",
  });
  for (const [id, kind, data] of [
    [project, "projects", recordSchema.parse({ name: "Selected project" })],
    [task, "tasks", taskData],
  ])
    await pool().query(
      "INSERT INTO records(id,workspace_id,kind,data) VALUES($1,$2,$3,$4)",
      [id, workspace, kind, data],
    );
  await pool().query(
    "INSERT INTO lead_drafts(id,user_id,name) VALUES($1,$2,$3)",
    [dataset, owner, "Synthetic source dataset"],
  );
  await pool().query(
    "INSERT INTO dataset_connections(draft_id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 day')",
    [dataset, owner, hash(bearer)],
  );
  const assignment = {
    assignmentId: randomUUID(),
    taskId: task,
    taskRevision: 1,
    projectId: project,
    workflowId: "local-review",
    workflowRevision: 1,
    principal: "agent:" + randomUUID(),
  };
  const binding = {
    version: 1,
    connectionId: randomUUID(),
    ownerId: owner,
    datasetId: dataset,
    sourceWorkspace: workspace,
    principal: assignment.principal,
    credentialId: "c".repeat(64),
    runtimeLeaseId: randomUUID(),
    runtimeBindingDigest: "d".repeat(64),
    tenant: "t",
    workspace,
    approvedAt: now - 1,
    expiresAt: now + 600000,
    completeTask,
    sourceConsent: "selected-tasks",
    assignments: [assignment],
  };
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: "test",
    CRM_WORKFLOW_ASSIGNMENTS_ENABLED: "1",
    CRM_WORKFLOW_ASSIGNMENT_BINDINGS_JSON: JSON.stringify([binding]),
    CRM_WORKFLOW_ROLES_DECISION_PUBLIC_KEY: pem(roles.publicKey),
    CRM_WORKFLOW_LEASE_PUBLIC_KEY: pem(workflow.publicKey),
    ROLES_ECOSYSTEM_REQUEST_PRIVATE_KEY: pem(crm.privateKey),
  };
  function headers(
    op: any,
    state = "running",
    mutate?: (decision: any, proof: any) => void,
    target = assignment,
  ) {
    const now = Date.now(),
      auth = workflowAssignmentAuthority(target, binding.connectionId, op);
    const request = {
      version: 1,
      source: "mcp.bittrees.org",
      audience: "https://roles.bittrees.org/api/authority/mcp-decision",
      requestId: randomUUID(),
      operationId: auth.operationId ?? randomUUID(),
      principal: binding.principal,
      credentialId: binding.credentialId,
      leaseId: binding.runtimeLeaseId,
      runtimeBindingDigest: binding.runtimeBindingDigest,
      delegationId: null,
      tenant: "t",
      workspace,
      project: "workflow",
      resource: "workflow:" + target.workflowId,
      action: auth.action,
      stage: "execute",
      parametersDigest: assignmentDigest(auth.parameters),
      issuedAt: now,
    };
    const decision = {
      version: 1,
      issuer: "https://roles.bittrees.org",
      audience: "https://mcp.bittrees.org",
      request,
      allowed: true,
      requiresSourceAuthorization: true,
      checkedAt: now,
      expiresAt: now + 5000,
    };
    const proof = {
      version: 1,
      issuer: "https://workflow.bittrees.org",
      audience: "https://crm.bittrees.org",
      kind: "crm-result-lease",
      state,
      assignmentDigest: assignmentDigest(target),
      connectionId: binding.connectionId,
      runId: op.runId,
      leaseId: op.leaseId,
      crmOperationId: op.crmOperationId,
      operation: op.kind,
      authorityOperationId: request.operationId,
      resultDigest:
        op.kind === "write" ? assignmentDigest(op.result) : op.resultDigest,
      principal: binding.principal,
      credentialId: binding.credentialId,
      runtimeLeaseId: binding.runtimeLeaseId,
      runtimeBindingDigest: binding.runtimeBindingDigest,
      tenant: "t",
      workspace,
      authorityRequestId: request.requestId,
      issuedAt: now,
      expiresAt: now + 4000,
    };
    mutate?.(decision, proof);
    const encode = (x: any) =>
      Buffer.from(JSON.stringify(x)).toString("base64url");
    return {
      "x-bittrees-roles-decision": encode({
        decision,
        signature: sign(
          null,
          Buffer.from(decisionMessage(decision)),
          roles.privateKey,
        ).toString("base64"),
      }),
      ...(["write", "complete", "completion"].includes(op.kind)
        ? {
            "x-bittrees-workflow-lease": encode({
              proof,
              signature: sign(
                null,
                Buffer.from(crmResultLeaseMessage(proof)),
                workflow.privateKey,
              ).toString("base64"),
            }),
          }
        : {}),
    };
  }
  const op = (kind: string, extra = {}) => ({
    kind,
    assignmentId: assignment.assignmentId,
    ...extra,
  });
  return {
    assignment,
    binding,
    env,
    bearer,
    owner,
    workspace,
    project,
    task,
    dataset,
    taskData,
    op,
    headers,
  };
}
async function snapshot() {
  const out: any = {};
  // Rate-limit bookkeeping is outside CRM business-state equality.
  for (const table of [
    "users",
    "workspaces",
    "lead_drafts",
    "dataset_connections",
    "members",
    "records",
    "crm_workflow_task_consents",
    "crm_workflow_assignments",
    "crm_workflow_result_receipts",
    "record_save_receipts",
    "audit",
  ])
    out[table] = (
      await pool().query(
        `SELECT to_jsonb(t) AS row FROM ${table} t ORDER BY to_jsonb(t)::text`,
      )
    ).rows;
  return JSON.stringify(out);
}

import {
  createWorkflowNoteConsentHandler,
  workflowNoteConsentMessage,
} from "../staging/workflow-note-consent-issuer";
test("protected staged note consent issuer: exact source read, tamper and authority denials, no CRM mutations", async () => {
  const network = globalThis.fetch;
  globalThis.fetch = async () => {
    throw Error("Network forbidden in fixture");
  };
  try {
    const f = await fixture(false);
    f.env.CRM_LEADS_ENABLED = "true";
    const review = await reviewTaskConsents(f.owner, f.dataset, f.env);
    const consent = {
      datasetId: f.dataset,
      action: "approve",
      reviewId: review.requests[0].reviewId,
    };
    await changeTaskConsent(f.owner, consent, f.env);
    const body = {
      version: 1,
      connectionId: f.binding.connectionId,
      assignment: f.assignment,
      originalRunId: randomUUID(),
      originalRunRevision: 1,
      destination: "crm-task-note-only",
    };
    let trusted: any = {
      ...body,
      ownerId: f.owner,
      tenant: f.binding.tenant,
      workspace: f.binding.workspace,
      credentialId: f.binding.credentialId,
      runtimeBindingDigest: f.binding.runtimeBindingDigest,
      runtimeLeaseId: f.binding.runtimeLeaseId,
      operationId: f.assignment.assignmentId,
      status: "paused",
      revoked: false,
      completeTask: false,
      expiresAt: Date.now() + 60000,
    };
    let readCount = 0,
      afterRead: (() => Promise<void>) | undefined;
    const reader = async () => {
      readCount++;
      if (afterRead) await afterRead();
      return trusted;
    };
    const op = f.op("claim", { operationId: f.assignment.assignmentId });
    const call = async (
      change: any = {},
      headerChange: any = {},
      handler = createWorkflowNoteConsentHandler({
        env: f.env,
        readPausedReview: reader,
      }),
      rolesChange?: any,
    ) => {
      const headers = f.headers(op, "running", rolesChange);
      return handler(
        new Request("https://fixture.invalid/staged-note-consent", {
          method: "POST",
          headers: {
            authorization: "Bearer " + f.bearer,
            ...headers,
            ...headerChange,
          },
          body: JSON.stringify({ ...body, ...change }),
        }),
      );
    };
    const disabled = await call();
    assert.equal(disabled.status, 404);
    assert.equal(disabled.headers.get("cache-control"), "no-store");
    f.env.CRM_WORKFLOW_NOTE_CONSENT_ENABLED = "1";
    assert.equal(
      (await call({}, {}, createWorkflowNoteConsentHandler({ env: f.env })))
        .status,
      404,
    );
    const initial = await snapshot();
    const good = await call();
    assert.equal(good.status, 200);
    assert.equal(good.headers.get("cache-control"), "no-store");
    const packet = await good.json();
    assert.equal(
      verifyEd25519(
        workflowNoteConsentMessage(packet.proof),
        packet.signature,
        pem(crm.publicKey),
      ),
      true,
    );
    assert.equal(packet.proof.assignmentDigest, assignmentDigest(f.assignment));
    assert.equal(packet.proof.originalRunId, body.originalRunId);
    assert.equal(packet.proof.kind, "workflow-note-consent");
    assert.ok(packet.proof.expiresAt - packet.proof.issuedAt <= 5000);
    assert.equal(
      JSON.stringify(packet).includes("Supplied synthetic instruction"),
      false,
    );
    assert.equal(await snapshot(), initial);
    // Independently pin the external wire domain and exact envelope fields.
    assert.equal(
      workflowNoteConsentMessage(packet.proof),
      "Bittrees CRM Workflows assignment proof v1\n" + canonical(packet.proof),
    );
    assert.deepEqual(Object.keys(packet.proof).sort(), [
      "assignmentDigest",
      "audience",
      "connectionId",
      "destination",
      "expiresAt",
      "issuedAt",
      "issuer",
      "kind",
      "originalRunId",
      "tenant",
      "version",
      "workspace",
    ]);
    for (const field of [
      { audience: "https://other.invalid" },
      { originalRunId: randomUUID() },
      { destination: "crm-task-status" },
      { expiresAt: Date.now() - 1 },
    ]) {
      assert.equal(
        verifyEd25519(
          workflowNoteConsentMessage({ ...packet.proof, ...field }),
          packet.signature,
          pem(crm.publicKey),
        ),
        false,
      );
    }
    const beforeLargeBody = readCount;
    assert.equal((await call({ padding: "x".repeat(9000) })).status, 403);
    assert.equal(readCount, beforeLargeBody);
    let canceled = false;
    const tooLarge = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(4001));
        controller.enqueue(new Uint8Array(4000));
      },
      cancel() {
        canceled = true;
      },
    });
    const streamRequest = {
      method: "POST",
      headers: { authorization: "Bearer " + f.bearer, ...f.headers(op) },
      body: tooLarge,
      duplex: "half" as const,
    };
    const handler = createWorkflowNoteConsentHandler({
      env: f.env,
      readPausedReview: reader,
    });
    assert.equal(
      (
        await handler(
          new Request(
            "https://fixture.invalid/staged-note-consent",
            streamRequest,
          ),
        )
      ).status,
      403,
    );
    assert.equal(canceled, true);
    assert.equal(readCount, beforeLargeBody);
    for (const change of [
      { originalRunId: randomUUID() },
      { originalRunRevision: 2 },
      { connectionId: randomUUID() },
      { assignment: { ...f.assignment, taskRevision: 2 } },
      { assignment: { ...f.assignment, assignmentId: randomUUID() } },
      { assignment: { ...f.assignment, projectId: randomUUID() } },
      { assignment: { ...f.assignment, principal: "agent:" + randomUUID() } },
      { destination: "crm-task-status" },
      { completeTask: true },
      { audience: "https://other.invalid" },
    ])
      assert.equal((await call(change)).status, 403);
    for (const headers of [
      { authorization: "Bearer " + "0".repeat(64) },
      { origin: "https://fixture.invalid" },
      { cookie: "a=b" },
      { "x-bittrees-roles-decision": "bad" },
    ])
      assert.equal((await call({}, headers)).status, 403);
    for (const mutate of [
      (d: any) => {
        d.allowed = false;
      },
      (d: any) => {
        d.expiresAt = Date.now() - 1;
      },
      (d: any) => {
        d.request.principal = "agent:" + randomUUID();
      },
      (d: any) => {
        d.request.operationId = randomUUID();
      },
      (d: any) => {
        d.request.audience = "https://other.invalid";
      },
      (d: any) => {
        d.request.credentialId = "f".repeat(64);
      },
      (d: any) => {
        d.request.leaseId = randomUUID();
      },
    ])
      assert.equal((await call({}, {}, undefined, mutate)).status, 403);
    const saved = structuredClone(trusted);
    for (const change of [
      { expiresAt: Date.now() - 1 },
      { revoked: true },
      { status: "running" },
      { completeTask: true },
      { operationId: randomUUID() },
      { tenant: "wrong" },
      { workspace: randomUUID() },
      { runtimeLeaseId: randomUUID() },
      { originalRunRevision: 2 },
    ]) {
      trusted = { ...saved, ...change };
      assert.equal((await call()).status, 403);
    }
    trusted = saved;
    // A trusted review changed after the source read must suppress the response.
    readCount = 0;
    afterRead = async () => {
      if (readCount === 2) trusted = { ...saved, revoked: true };
    };
    assert.equal((await call()).status, 403);
    afterRead = undefined;
    trusted = saved;
    // Retry/lost response reads only: no assignment, receipt or note is created.
    assert.equal((await call()).status, 200);
    assert.equal((await call()).status, 200);
    assert.equal(await snapshot(), initial);
    // Current task revision, source consent, and owner membership are source-local.
    await pool().query("UPDATE records SET version=2 WHERE id=$1", [f.task]);
    assert.equal((await call()).status, 403);
    await pool().query("UPDATE records SET version=1 WHERE id=$1", [f.task]);
    await pool().query("UPDATE members SET role='viewer' WHERE user_id=$1", [
      f.owner,
    ]);
    assert.equal((await call()).status, 403);
    await pool().query("UPDATE members SET role='owner' WHERE user_id=$1", [
      f.owner,
    ]);
    await pool().query(
      "UPDATE crm_workflow_task_consents SET expires_at=now()-interval '1 second' WHERE dataset_id=$1",
      [f.dataset],
    );
    assert.equal((await call()).status, 403);
    await pool().query(
      "UPDATE crm_workflow_task_consents SET expires_at=to_timestamp($2/1000.0) WHERE dataset_id=$1",
      [f.dataset, f.binding.expiresAt],
    );
    const envBytes = f.env.CRM_WORKFLOW_ASSIGNMENT_BINDINGS_JSON;
    f.env.CRM_WORKFLOW_ASSIGNMENT_BINDINGS_JSON = JSON.stringify([
      {
        ...f.binding,
        approvedAt: Date.now() - 2000,
        expiresAt: Date.now() - 1,
      },
    ]);
    assert.equal((await call()).status, 403);
    f.env.CRM_WORKFLOW_ASSIGNMENT_BINDINGS_JSON = envBytes;
    await changeTaskConsent(f.owner, { ...consent, action: "revoke" }, f.env);
    const revoked = await snapshot();
    assert.equal((await call()).status, 403);
    assert.equal(await snapshot(), revoked);
    for (const table of [
      "crm_workflow_assignments",
      "crm_workflow_result_receipts",
      "record_save_receipts",
    ])
      assert.equal(
        (await pool().query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0]
          .n,
        0,
      );
  } finally {
    globalThis.fetch = network;
  }
});
