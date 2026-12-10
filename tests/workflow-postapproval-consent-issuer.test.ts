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
  assignmentDigest,
  workflowAssignmentAuthority,
} from "../lib/workflow-assignment-transport.mjs";
import { decisionMessage } from "../lib/source-handoff/roles-proof.mjs";
import { hash } from "../lib/auth";
import { recordSchema } from "../lib/model";

import {
  verifyEd25519,
  DECISION_ENDPOINT,
} from "../lib/source-handoff/roles-proof.mjs";
const roles = generateKeyPairSync("ed25519"),
  workflow = generateKeyPairSync("ed25519"),
  crm = generateKeyPairSync("ed25519");
const pem = (key: any) =>
  key
    .export({ format: "pem", type: key.type === "private" ? "pkcs8" : "spki" })
    .toString();
const isolated = "workflow_postnote_" + randomUUID().replaceAll("-", "");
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
    approvedAt: now - 60_000,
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
  return { assignment, binding, env, bearer, owner, task, dataset, workspace };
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
  createWorkflowPostapprovalConsentHandler,
  currentNoteConsentParameters,
  verifyWorkflowPostapprovalConsent,
  workflowPostapprovalConsentMessage,
  type CommittedWorkflowNoteReview,
  type ReadCommittedWorkflowNoteReview,
  type WorkflowPostapprovalConsentInput,
} from "../staging/workflow-postapproval-consent-issuer";
import { createPrivateWorkflowNoteIssuerHost } from "../staging/workflow-note-issuer-private-host";
import {
  createPrivateWorkflowNoteIssuerIngress,
  CRM_NOTE_INGRESS,
  type ReviewedCrmNoteIngress,
} from "../staging/workflow-note-issuer-private-ingress";

test("postapproval consent holds on stale or changed committed readback and original authority, without mutating CRM", async (t) => {
  t.mock.method(globalThis, "fetch", () =>
    assert.fail("Unexpected outbound request"),
  );
  const f = await fixture();
  f.env.CRM_LEADS_ENABLED = "true";
  const consentReview = await reviewTaskConsents(f.owner, f.dataset, f.env);
  const consent = {
    datasetId: f.dataset,
    action: "approve" as const,
    reviewId: consentReview.requests[0].reviewId,
  };
  await changeTaskConsent(f.owner, consent, f.env);
  const body: WorkflowPostapprovalConsentInput = {
    version: 1,
    connectionId: f.binding.connectionId,
    assignment: f.assignment,
    originalRunId: randomUUID(),
    originalRunRevision: 1,
    destination: "crm-task-note-only",
    purpose: "crm-note-delayed-pickup",
  };
  const reviewed: CommittedWorkflowNoteReview = {
    version: 1,
    connectionId: body.connectionId,
    assignment: body.assignment,
    originalRunId: body.originalRunId,
    originalRunRevision: body.originalRunRevision,
    originalOperationId: f.assignment.assignmentId,
    owner: randomUUID(),
    tenant: f.binding.tenant,
    workspace: f.workspace,
    credentialId: f.binding.credentialId,
    runtimeBindingDigest: f.binding.runtimeBindingDigest,
    runtimeLeaseId: f.binding.runtimeLeaseId,
    policyVersion: 31,
    policyDigest: "e".repeat(64),
    reviewExpiresAt: f.binding.expiresAt - 1000,
    queuedAt: Date.now() - 30000,
    readAt: Date.now(),
    revoked: false,
    runState: "running",
    runRevision: 2,
    runAssignmentId: f.assignment.assignmentId,
    runAssignmentDigest: assignmentDigest(f.assignment),
    jobCount: 1,
    jobConnectionId: f.binding.connectionId,
    jobIndex: 0,
    jobState: "queued",
    approvalEventCount: 1,
  };
  let reads = 0;
  let provide: (count: number) => unknown = () => ({
    ...reviewed,
    readAt: Date.now(),
  });
  const provider: ReadCommittedWorkflowNoteReview = async (input) => {
    const { purpose, ...expected } = body;
    assert.deepEqual(input, expected);
    assert.deepEqual(
      Object.keys(input).sort(),
      [
        "assignment",
        "connectionId",
        "destination",
        "originalRunId",
        "originalRunRevision",
        "version",
      ].sort(),
    );
    return provide(++reads);
  };
  const handler = createWorkflowPostapprovalConsentHandler({
    env: f.env,
    readCommittedReview: provider,
  });
  const decisionHeader = (requestChange = {}, decisionChange = {}) => {
    const now = Date.now();
    const request = {
      version: 1,
      source: "mcp.bittrees.org",
      audience: DECISION_ENDPOINT,
      requestId: randomUUID(),
      operationId: f.assignment.assignmentId,
      principal: f.assignment.principal,
      credentialId: f.binding.credentialId,
      leaseId: f.binding.runtimeLeaseId,
      runtimeBindingDigest: f.binding.runtimeBindingDigest,
      delegationId: null,
      tenant: f.binding.tenant,
      workspace: f.workspace,
      project: "workflow",
      resource: "workflow:" + f.assignment.workflowId,
      action: "workflow:claim",
      stage: "execute",
      parametersDigest: assignmentDigest(currentNoteConsentParameters(body)),
      issuedAt: now,
      ...requestChange,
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
      leaseId: request.leaseId,
      policyDigest: reviewed.policyDigest,
      policyVersion: reviewed.policyVersion,
      ...decisionChange,
    };
    const signature = sign(
      null,
      Buffer.from(decisionMessage(decision)),
      roles.privateKey,
    ).toString("base64");
    return Buffer.from(JSON.stringify({ decision, signature })).toString(
      "base64url",
    );
  };
  const call = (
    change = {},
    decision = decisionHeader(),
    target = handler,
    url = "https://fixture.invalid/postapproval",
  ) =>
    target(
      new Request(url, {
        method: "POST",
        headers: {
          authorization: "Bearer " + f.bearer,
          "x-bittrees-roles-decision": decision,
          "content-type": "application/json",
        },
        body: JSON.stringify({ ...body, ...change }),
      }),
    );
  const disabled = await call();
  assert.equal(disabled.status, 404);
  assert.equal(disabled.headers.get("cache-control"), "no-store");
  f.env.CRM_WORKFLOW_POSTAPPROVAL_CONSENT_ENABLED = "1";
  assert.equal(
    (
      await call(
        {},
        decisionHeader(),
        createWorkflowPostapprovalConsentHandler({ env: f.env }),
      )
    ).status,
    404,
  );
  assert.equal(reads, 0);

  const initial = await snapshot();
  const trusted = { ...reviewed, readAt: Date.now() - 4000 };
  provide = () => trusted;
  const response = await call();
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(reads, 2);
  const packet = await response.json();
  assert.equal(packet.proof.sourceWindowExpiresAt, f.binding.expiresAt);
  assert.equal(packet.proof.kind, "workflow-note-postapproval-consent");
  assert.equal(packet.proof.completeTask, false);
  assert.ok(packet.proof.expiresAt <= trusted.readAt + 5000);
  assert.ok(packet.proof.expiresAt <= trusted.reviewExpiresAt);
  assert.match(
    workflowPostapprovalConsentMessage(packet.proof),
    /^Bittrees CRM Workflows assignment proof v1\n/,
  );
  const expected = {
    body,
    approval: trusted,
    sourceWindowExpiresAt: f.binding.expiresAt,
  };
  assert.deepEqual(
    verifyWorkflowPostapprovalConsent(packet, expected, pem(crm.publicKey)),
    packet.proof,
  );
  assert.equal(
    verifyEd25519(
      workflowPostapprovalConsentMessage(packet.proof),
      packet.signature,
      pem(crm.publicKey),
    ),
    true,
  );
  assert.throws(() =>
    verifyWorkflowPostapprovalConsent(
      packet,
      expected,
      pem(crm.publicKey),
      packet.proof.expiresAt,
    ),
  );
  assert.throws(() =>
    verifyWorkflowPostapprovalConsent(
      packet,
      { ...expected, sourceWindowExpiresAt: f.binding.expiresAt + 60000 },
      pem(crm.publicKey),
    ),
  );
  for (const altered of [
    { ...packet.proof, audience: "https://workflow.bittrees.org" },
    { ...packet.proof, purpose: "workflow_claim" },
    { ...packet.proof, originalOperationId: randomUUID() },
    { ...packet.proof, completeTask: true },
    { ...packet.proof, expiresAt: packet.proof.expiresAt + 400 },
  ]) {
    const signature = sign(
      null,
      Buffer.from(workflowPostapprovalConsentMessage(altered)),
      crm.privateKey,
    ).toString("base64");
    assert.throws(() =>
      verifyWorkflowPostapprovalConsent(
        { proof: altered, signature },
        expected,
        pem(crm.publicKey),
      ),
    );
  }
  assert.equal(await snapshot(), initial);

  // Exercise the actual issuer and CRM transaction through its independent
  // fixed Workflow adapter. Only the destination and decision broker are mocks.
  const privateReadBearer = "independent-crm-workflow-read-credential";
  const outbound: { url: string; tool: string; requestId: string }[] = [];
  let responseMode = "normal",
    decisionMode = "normal",
    repeated = randomUUID(),
    cancelled = false;
  let identitySwap = false;
  const issuerCustody: ReviewedCrmNoteIngress = {
    env: f.env,
    authenticatePrivatePeer: async ({ phase }) => {
      return (phase === "paused") !== identitySwap
        ? "workflow-note-approval"
        : "mcp-note-delayed-pickup";
    },
    pin: {
      binding: f.binding,
      originalRunId: body.originalRunId,
      originalRunRevision: body.originalRunRevision,
    },
    ports: {
      workflowsReadBearer: privateReadBearer,
      readDecision: async ({
        phase,
        body: scope,
        parameters,
        deadline,
        signal,
      }) => {
        assert.equal(scope.originalRunId, body.originalRunId);
        assert.ok(deadline > Date.now() && deadline <= Date.now() + 2000);
        assert.equal(signal.aborted, false);
        assert.deepEqual(parameters.arguments, {
          connectionId: body.connectionId,
          workflowId: body.assignment.workflowId,
          assignmentDigest: assignmentDigest(body.assignment),
        });
        assert.equal(
          parameters.tool,
          phase === "paused"
            ? "workflow_crm_paused_note_readback"
            : "workflow_crm_task",
        );
        return decisionHeader(
          {
            parametersDigest: assignmentDigest(
              decisionMode === "wrong-purpose"
                ? currentNoteConsentParameters(body)
                : parameters,
            ),
            ...(decisionMode === "replay" ? { requestId: repeated } : {}),
          },
          decisionMode === "wrong-policy" ? { policyVersion: 32 } : {},
        );
      },
      requestFromPrivateWorkflows: async (url, init) => {
        const phase = url.endsWith("/paused") ? "paused" : "committed";
        const headers = new Headers(init.headers);
        assert.equal(
          url,
          "https://workflow.bittrees.org/api/task-runs/" +
            body.originalRunId +
            "/note-review/" +
            phase,
        );
        assert.equal(init.method, "POST");
        assert.equal(init.redirect, "error");
        assert.equal(init.credentials, "omit");
        assert.equal(init.cache, "no-store");
        assert.equal(
          headers.get("authorization"),
          "Bearer " + privateReadBearer,
        );
        assert.notEqual(headers.get("authorization"), "Bearer " + f.bearer);
        assert.deepEqual(
          [...headers.keys()],
          ["authorization", "content-type", "x-bittrees-roles-decision"],
        );
        const envelope = JSON.parse(
          Buffer.from(
            headers.get("x-bittrees-roles-decision")!,
            "base64url",
          ).toString("utf8"),
        );
        const sourceBody = JSON.parse(init.body as string);
        assert.equal(sourceBody.originalRunId, body.originalRunId);
        assert.equal(Object.hasOwn(sourceBody, "purpose"), false);
        outbound.push({
          url,
          tool: phase,
          requestId: envelope.decision.request.requestId,
        });
        if (responseMode === "stall") {
          await new Promise<never>((_, reject) =>
            init.signal?.addEventListener(
              "abort",
              () => {
                cancelled = true;
                reject(new Error("Fixture aborted"));
              },
              { once: true },
            ),
          );
        }
        const expiry = Math.min(envelope.decision.expiresAt, Date.now() + 1000);
        const response =
          responseMode === "oversized"
            ? new Response(JSON.stringify({ padding: "x".repeat(8100) }), {
                headers: { "content-type": "application/json" },
              })
            : Response.json(
                phase === "paused"
                  ? {
                      ...sourceBody,
                      ownerId: f.owner,
                      tenant: f.binding.tenant,
                      workspace: f.workspace,
                      credentialId: f.binding.credentialId,
                      runtimeBindingDigest: f.binding.runtimeBindingDigest,
                      runtimeLeaseId: f.binding.runtimeLeaseId,
                      operationId: body.assignment.assignmentId,
                      status: "paused",
                      revoked: false,
                      completeTask: false,
                      expiresAt: expiry,
                    }
                  : {
                      ...reviewed,
                      readAt: Date.now(),
                      reviewExpiresAt:
                        responseMode === "lifetime"
                          ? envelope.decision.expiresAt + 1
                          : expiry,
                    },
              );
        Object.defineProperty(response, "url", {
          value:
            responseMode === "different-origin" ? "https://other.invalid" : url,
        });
        return response;
      },
    },
  };
  const issuerSource = createPrivateWorkflowNoteIssuerHost(issuerCustody);
  const ingress = createPrivateWorkflowNoteIssuerIngress(issuerCustody);
  assert.equal(
    (await call({}, decisionHeader(), issuerSource.committed)).status,
    404,
  );
  assert.equal(outbound.length, 0);
  f.env.CRM_WORKFLOW_PRIVATE_NOTE_HOST_ENABLED = "1";
  const current = await call({}, decisionHeader(), issuerSource.committed);
  assert.equal(current.status, 200, await current.clone().text());
  assert.equal(current.headers.get("cache-control"), "no-store");
  assert.equal((await current.json()).proof.completeTask, false);
  assert.equal(outbound.length, 2);
  assert.notEqual(outbound[0].requestId, outbound[1].requestId);
  f.env.CRM_WORKFLOW_NOTE_CONSENT_ENABLED = "1";
  const pausedParams = workflowAssignmentAuthority(
    body.assignment,
    body.connectionId,
    {
      kind: "claim",
      assignmentId: body.assignment.assignmentId,
      operationId: body.assignment.assignmentId,
    },
  ).parameters;
  const paused = await call(
    { purpose: undefined },
    decisionHeader({ parametersDigest: assignmentDigest(pausedParams) }),
    issuerSource.paused,
  );
  assert.equal(paused.status, 200, await paused.clone().text());
  assert.equal((await paused.json()).proof.kind, "workflow-note-consent");
  assert.deepEqual(
    outbound.map((r) => r.tool),
    ["committed", "committed", "paused", "paused"],
  );
  for (const mode of ["wrong-purpose", "wrong-policy"]) {
    decisionMode = mode;
    const start: number = outbound.length;
    assert.equal(
      (await call({}, decisionHeader(), issuerSource.committed)).status,
      403,
    );
    assert.equal(outbound.length, start);
  }
  decisionMode = "replay";
  const start: number = outbound.length;
  assert.equal(
    (await call({}, decisionHeader(), issuerSource.committed)).status,
    403,
  );
  assert.equal(outbound.length, start + 1);
  decisionMode = "normal";
  for (const mode of ["oversized", "different-origin", "lifetime", "stall"]) {
    responseMode = mode;
    assert.equal(
      (await call({}, decisionHeader(), issuerSource.committed)).status,
      403,
    );
  }
  assert.equal(cancelled, true);
  responseMode = "normal";
  const sent = outbound.length;
  assert.equal(
    (
      await issuerSource.committed(
        new Request("https://fixture.invalid/postapproval", {
          method: "POST",
          headers: {
            authorization: "Bearer " + privateReadBearer,
            "x-bittrees-roles-decision": decisionHeader(),
          },
          body: JSON.stringify(body),
        }),
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await call(
        { originalRunId: randomUUID() },
        decisionHeader(),
        issuerSource.committed,
      )
    ).status,
    403,
  );
  assert.equal(outbound.length, sent);
  assert.equal(await snapshot(), initial);

  const stagedIngressStart = outbound.length;
  const origin = "https://crm.bittrees.org";
  const pausedUrl = origin + CRM_NOTE_INGRESS.paused;
  const committedUrl = origin + CRM_NOTE_INGRESS.committed;
  assert.equal(
    (await call({}, decisionHeader(), ingress.committed, committedUrl)).status,
    200,
  );
  assert.equal(
    (
      await call(
        { purpose: undefined },
        decisionHeader({ parametersDigest: assignmentDigest(pausedParams) }),
        ingress.paused,
        pausedUrl,
      )
    ).status,
    200,
  );
  assert.equal(outbound.length, stagedIngressStart + 4);
  const noMoreTransport = outbound.length;
  const ordinaryTaskProof = decisionHeader({
    parametersDigest: assignmentDigest({
      tool: "workflow_crm_task",
      arguments: {
        connectionId: body.connectionId,
        workflowId: body.assignment.workflowId,
        assignmentDigest: assignmentDigest(body.assignment),
      },
    }),
  });
  assert.equal(
    (await call({}, ordinaryTaskProof, ingress.committed, committedUrl)).status,
    403,
  );
  assert.equal(
    (await call({}, decisionHeader(), ingress.committed, pausedUrl)).status,
    403,
  );
  assert.equal(
    (
      await call(
        {},
        decisionHeader(),
        ingress.committed,
        committedUrl + "?jobId=1",
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await call(
        {},
        decisionHeader(),
        ingress.committed,
        committedUrl.replace("crm.bittrees.org", "fixture.invalid"),
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await call(
        { assignment: { ...body.assignment, taskId: randomUUID() } },
        decisionHeader(),
        ingress.committed,
        committedUrl,
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await call(
        { purpose: undefined },
        decisionHeader(),
        ingress.paused,
        pausedUrl,
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await call(
        {},
        decisionHeader({ parametersDigest: assignmentDigest(pausedParams) }),
        ingress.committed,
        committedUrl,
      )
    ).status,
    403,
  );
  identitySwap = true;
  assert.equal(
    (await call({}, decisionHeader(), ingress.committed, committedUrl)).status,
    403,
  );
  assert.equal(
    (
      await call(
        { purpose: undefined },
        decisionHeader({ parametersDigest: assignmentDigest(pausedParams) }),
        ingress.paused,
        pausedUrl,
      )
    ).status,
    403,
  );
  identitySwap = false;
  for (const headers of [
    { cookie: "session=x" },
    { origin: origin },
    { "sec-fetch-site": "same-origin" },
  ] as Record<string, string>[]) {
    assert.equal(
      (
        await ingress.committed(
          new Request(committedUrl, {
            method: "POST",
            body: JSON.stringify(body),
            headers: {
              authorization: "Bearer " + f.bearer,
              "x-bittrees-roles-decision": decisionHeader(),
              "content-type": "application/json",
              ...headers,
            },
          }),
        )
      ).status,
      403,
    );
  }
  assert.equal(outbound.length, noMoreTransport);
  assert.equal(await snapshot(), initial);

  const beforeDenied = reads;
  for (const reqChange of [
    { purpose: "workflow_claim" },
    { originalRunRevision: 2 },
    { destination: "crm-task-status" },
    { padding: "x".repeat(9000) },
  ])
    assert.equal((await call(reqChange)).status, 403);
  for (const signed of [
    decisionHeader({
      parametersDigest: assignmentDigest({ tool: "workflow_claim" }),
    }),
    decisionHeader({ resource: "workflow:other" }),
    decisionHeader({ operationId: randomUUID() }),
    decisionHeader({}, { allowed: false }),
    decisionHeader({}, { expiresAt: Date.now() - 1 }),
    decisionHeader({}, { audience: "https://workflow.bittrees.org" }),
  ])
    assert.equal((await call({}, signed)).status, 403);
  assert.equal(
    (
      await call(
        {},
        decisionHeader(),
        handler,
        "https://fixture.invalid/postapproval?unexpected=true",
      )
    ).status,
    403,
  );
  assert.equal(reads, beforeDenied);
  for (const change of [
    { runState: "paused" },
    { runState: "complete" },
    { jobState: "complete" },
    { jobCount: 2 },
    { approvalEventCount: 0 },
    { revoked: true },
    { originalOperationId: randomUUID() },
    { jobConnectionId: randomUUID() },
    { workspace: randomUUID() },
    { credentialId: "a".repeat(64) },
    { runRevision: 1 },
    { policyVersion: 32 },
    { policyDigest: "a".repeat(64) },
    { reviewExpiresAt: Date.now() - 1 },
    { readAt: Date.now() - 6000 },
    { readAt: Date.now() + 60000 },
  ]) {
    provide = () => ({ ...reviewed, readAt: Date.now(), ...change });
    assert.equal((await call()).status, 403, JSON.stringify(change));
  }
  reads = 0;
  provide = (count) => ({
    ...reviewed,
    readAt: Date.now(),
    runRevision: count === 2 ? 3 : 2,
  });
  assert.equal((await call()).status, 403);
  assert.equal(reads, 2);
  assert.equal(await snapshot(), initial);

  reads = 0;
  let firstDeadline = 0;
  provide = (count) => {
    const now = Date.now();
    if (count === 1) firstDeadline = now + 1600;
    return {
      ...reviewed,
      readAt: now,
      reviewExpiresAt: count === 1 ? firstDeadline : now + 20_000,
    };
  };
  const short = await call();
  assert.equal(short.status, 200, await short.clone().text());
  const shortPacket = await short.json();
  assert.ok(shortPacket.proof.expiresAt <= firstDeadline);
  assert.equal(shortPacket.proof.sourceWindowExpiresAt, f.binding.expiresAt);
  provide = () => ({ ...reviewed, readAt: Date.now() });
  const replay = await call();
  assert.equal(replay.status, 200);
  assert.equal(
    (await replay.json()).proof.originalOperationId,
    packet.proof.originalOperationId,
  );
  assert.equal(await snapshot(), initial);

  await pool().query("UPDATE records SET version=2 WHERE id=$1", [f.task]);
  assert.equal((await call()).status, 403);
  await pool().query("UPDATE records SET version=1 WHERE id=$1", [f.task]);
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
      (await pool().query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n,
      0,
    );
});
