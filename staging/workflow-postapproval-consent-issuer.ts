import {
  readBoundedNoteConsentBody,
  type WorkflowNoteReadContext,
} from "./workflow-note-consent-body";
import { createPrivateKey, sign } from "node:crypto";
import { z } from "zod";
import { transaction } from "../lib/db";
import { checkRecordAccess } from "../lib/access";
import {
  configuredWorkflowBindings,
  selectedTaskAuthority,
} from "../lib/workflow-task-consent";
import { workflowAssignmentDatasetAuthority } from "../lib/datasets";
import {
  verifyDecision,
  verifyEd25519,
  DECISION_ENDPOINT,
} from "../lib/source-handoff/roles-proof.mjs";
import {
  workflowAssignment,
  assignmentDigest,
} from "../lib/workflow-assignment-transport.mjs";
import { canonical } from "../lib/source-handoff/roles-proof.mjs";

// Separate staged postapproval reader. No route imports or mounts it.
// This proof is never an approval, work lease, result or finalization receipt.
const bodySchema = z.strictObject({
  version: z.literal(1),
  connectionId: z.uuid(),
  assignment: workflowAssignment,
  originalRunId: z.uuid(),
  originalRunRevision: z.int().positive(),
  destination: z.literal("crm-task-note-only"),
  purpose: z.literal("crm-note-delayed-pickup"),
});
const snapshotSchema = z.strictObject({
  version: z.literal(1),
  connectionId: z.uuid(),
  assignment: workflowAssignment,
  originalRunId: z.uuid(),
  originalRunRevision: z.int().positive(),
  originalOperationId: z.uuid(),
  owner: z.string().min(1).max(128),
  tenant: z.string().min(1).max(128),
  workspace: z.uuid(),
  credentialId: z.string().regex(/^[a-f0-9]{64}$/),
  runtimeBindingDigest: z.string().regex(/^[a-f0-9]{64}$/),
  runtimeLeaseId: z.uuid(),
  policyVersion: z.int().positive(),
  policyDigest: z.string().regex(/^[a-f0-9]{64}$/),
  reviewExpiresAt: z.int().positive(),
  queuedAt: z.int().positive(),
  readAt: z.int().positive(),
  revoked: z.literal(false),
  runState: z.literal("running"),
  runRevision: z.int().positive(),
  runAssignmentId: z.uuid(),
  runAssignmentDigest: z.string().regex(/^[a-f0-9]{64}$/),
  jobCount: z.literal(1),
  jobConnectionId: z.uuid(),
  jobIndex: z.literal(0),
  jobState: z.enum(["queued", "running"]),
  approvalEventCount: z.literal(1),
});
export type WorkflowPostapprovalConsentInput = z.infer<typeof bodySchema>;
export type CommittedWorkflowNoteReview = z.infer<typeof snapshotSchema>;
export type ReadCommittedWorkflowNoteReview = (
  request: Omit<WorkflowPostapprovalConsentInput, "purpose">,
  context: WorkflowNoteReadContext,
) => Promise<unknown>;
const maximumProofAgeMs = 5000;

export const currentNoteConsentParameters = (
  body: z.infer<typeof bodySchema>,
) => ({
  tool: "workflow_crm_postapproval_note_consent",
  arguments: {
    connectionId: body.connectionId,
    workflowId: body.assignment.workflowId,
    assignmentDigest: assignmentDigest(body.assignment),
    originalRunId: body.originalRunId,
    originalRunRevision: body.originalRunRevision,
    destination: body.destination,
    purpose: body.purpose,
    operationId: body.assignment.assignmentId,
  },
});
const deny = () =>
  Object.assign(Error("Current exact CRM note consent required."), {
    status: 403,
  });
export const workflowPostapprovalConsentMessage = (proof: unknown) =>
  "Bittrees CRM Workflows assignment proof v1\n" + canonical(proof);

export const workflowPostapprovalConsentProof = z.strictObject({
  version: z.literal(1),
  issuer: z.literal("https://crm.bittrees.org"),
  audience: z.literal("https://mcp.bittrees.org"),
  kind: z.literal("workflow-note-postapproval-consent"),
  purpose: z.literal("crm-note-delayed-pickup"),
  assignmentDigest: z.string().regex(/^[a-f0-9]{64}$/),
  connectionId: z.uuid(),
  originalRunId: z.uuid(),
  originalRunRevision: z.int().positive(),
  originalOperationId: z.uuid(),
  runRevision: z.int().positive(),
  queuedAt: z.int().positive(),
  approvalDigest: z.string().regex(/^[a-f0-9]{64}$/),
  policyVersion: z.int().positive(),
  policyDigest: z.string().regex(/^[a-f0-9]{64}$/),
  credentialId: z.string().regex(/^[a-f0-9]{64}$/),
  runtimeBindingDigest: z.string().regex(/^[a-f0-9]{64}$/),
  runtimeLeaseId: z.uuid(),
  sourceWindowExpiresAt: z.int().positive(),
  completeTask: z.literal(false),
  tenant: z.string().min(1).max(128),
  workspace: z.uuid(),
  destination: z.literal("crm-task-note-only"),
  issuedAt: z.int().positive(),
  expiresAt: z.int().positive(),
});
// Metadata-only digest of the exact committed approval. A digest is not authority.
export function workflowPostapprovalApprovalDigest(
  review: z.infer<typeof snapshotSchema>,
  destination: "crm-task-note-only",
) {
  return assignmentDigest({
    assignmentDigest: review.runAssignmentDigest,
    connectionId: review.connectionId,
    originalRunId: review.originalRunId,
    originalRunRevision: review.originalRunRevision,
    originalOperationId: review.originalOperationId,
    runRevision: review.runRevision,
    queuedAt: review.queuedAt,
    owner: review.owner,
    tenant: review.tenant,
    workspace: review.workspace,
    credentialId: review.credentialId,
    runtimeBindingDigest: review.runtimeBindingDigest,
    runtimeLeaseId: review.runtimeLeaseId,
    policyVersion: review.policyVersion,
    policyDigest: review.policyDigest,
    jobConnectionId: review.jobConnectionId,
    jobIndex: review.jobIndex,
    destination,
  });
}
// Composition helper only. The caller must independently authenticate the
// committed Workflows readback and obtain the ORIGINAL source window from its
// trusted pin; neither may be taken from this packet or untrusted request data.
export function verifyWorkflowPostapprovalConsent(
  packet: unknown,
  expected: {
    body: z.infer<typeof bodySchema>;
    approval: z.infer<typeof snapshotSchema>;
    sourceWindowExpiresAt: number;
  },
  key: string,
  now = Date.now(),
) {
  const envelope = z
    .strictObject({
      proof: workflowPostapprovalConsentProof,
      signature: z.string().min(1).max(128),
    })
    .parse(packet);
  const p = envelope.proof,
    b = bodySchema.parse(expected.body),
    a = snapshotSchema.parse(expected.approval);
  const assignmentHash = assignmentDigest(b.assignment);
  if (
    p.issuedAt > now ||
    p.expiresAt <= now ||
    p.expiresAt <= p.issuedAt ||
    p.expiresAt - p.issuedAt > maximumProofAgeMs ||
    !Number.isSafeInteger(expected.sourceWindowExpiresAt) ||
    p.sourceWindowExpiresAt !== expected.sourceWindowExpiresAt ||
    p.expiresAt > expected.sourceWindowExpiresAt ||
    p.expiresAt > a.reviewExpiresAt ||
    p.expiresAt > a.readAt + maximumProofAgeMs ||
    a.readAt > now ||
    now - a.readAt >= maximumProofAgeMs ||
    a.queuedAt > a.readAt ||
    a.runRevision <= b.originalRunRevision ||
    a.connectionId !== b.connectionId ||
    a.jobConnectionId !== b.connectionId ||
    a.originalRunId !== b.originalRunId ||
    a.originalRunRevision !== b.originalRunRevision ||
    a.originalOperationId !== b.assignment.assignmentId ||
    a.runAssignmentId !== b.assignment.assignmentId ||
    a.runAssignmentDigest !== assignmentHash ||
    assignmentDigest(a.assignment) !== assignmentHash ||
    p.assignmentDigest !== assignmentHash ||
    p.connectionId !== b.connectionId ||
    p.originalRunId !== b.originalRunId ||
    p.originalRunRevision !== b.originalRunRevision ||
    p.originalOperationId !== b.assignment.assignmentId ||
    p.approvalDigest !== workflowPostapprovalApprovalDigest(a, b.destination) ||
    p.runRevision !== a.runRevision ||
    p.queuedAt !== a.queuedAt ||
    p.policyVersion !== a.policyVersion ||
    p.policyDigest !== a.policyDigest ||
    p.tenant !== a.tenant ||
    p.workspace !== a.workspace ||
    p.credentialId !== a.credentialId ||
    p.runtimeBindingDigest !== a.runtimeBindingDigest ||
    p.runtimeLeaseId !== a.runtimeLeaseId ||
    !verifyEd25519(
      workflowPostapprovalConsentMessage(p),
      envelope.signature,
      key,
    )
  )
    throw deny();
  return p;
}

export function createWorkflowPostapprovalConsentHandler({
  readCommittedReview,
  env = process.env,
}: {
  // Must independently authenticate the existing Workflows source and fetch
  // the current exact committed approval/job readback. No live adapter ships in this stage.
  readCommittedReview?: ReadCommittedWorkflowNoteReview;
  env?: NodeJS.ProcessEnv;
} = {}) {
  return async (request: Request): Promise<Response> => {
    try {
      if (
        env.CRM_WORKFLOW_ASSIGNMENTS_ENABLED !== "1" ||
        env.CRM_WORKFLOW_POSTAPPROVAL_CONSENT_ENABLED !== "1" ||
        !readCommittedReview
      )
        return new Response(null, {
          status: 404,
          headers: { "cache-control": "no-store" },
        });
      if (
        request.method !== "POST" ||
        new URL(request.url).search ||
        request.headers.has("origin") ||
        request.headers.has("cookie")
      )
        throw deny();
      const auth = request.headers.get("authorization") ?? "";
      if (!/^Bearer [a-f0-9]{64}$/.test(auth)) throw deny();
      const body = bodySchema.parse(
        JSON.parse(await readBoundedNoteConsentBody(request)),
      );
      const bytes = env.CRM_WORKFLOW_ASSIGNMENT_BINDINGS_JSON ?? "[]";
      const matches = configuredWorkflowBindings(bytes).filter(
        (b) => b.connectionId === body.connectionId,
      );
      if (matches.length !== 1) throw deny();
      const binding = matches[0];
      if (
        binding.completeTask ||
        assignmentDigest(body.assignment) !==
          assignmentDigest(
            binding.assignments.find(
              (a) => a.assignmentId === body.assignment.assignmentId,
            ) ?? null,
          )
      )
        throw deny();
      const headers = Object.fromEntries(request.headers);
      const guard = () => {
        const now = Date.now();
        if (binding.approvedAt > now || binding.expiresAt <= now) throw deny();
        const encoded = headers["x-bittrees-roles-decision"];
        if (
          typeof encoded !== "string" ||
          !/^[A-Za-z0-9_-]{1,16384}$/.test(encoded)
        )
          throw deny();
        const packet = JSON.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(
            Buffer.from(encoded, "base64url"),
          ),
        );
        const r = packet?.decision?.request;
        const d = verifyDecision(
          packet,
          r,
          env.CRM_WORKFLOW_ROLES_DECISION_PUBLIC_KEY,
          now,
        );
        if (
          !d.allowed ||
          d.expiresAt <= d.checkedAt ||
          r.version !== 1 ||
          r.source !== "mcp.bittrees.org" ||
          r.audience !== DECISION_ENDPOINT ||
          !z.uuid().safeParse(r.requestId).success ||
          r.operationId !== body.assignment.assignmentId ||
          r.principal !== binding.principal ||
          r.credentialId !== binding.credentialId ||
          r.leaseId !== binding.runtimeLeaseId ||
          r.runtimeBindingDigest !== binding.runtimeBindingDigest ||
          r.delegationId !== null ||
          r.tenant !== binding.tenant ||
          r.workspace !== binding.workspace ||
          r.project !== "workflow" ||
          r.resource !== "workflow:" + body.assignment.workflowId ||
          r.action !== "workflow:claim" ||
          r.stage !== "execute" ||
          r.parametersDigest !==
            assignmentDigest(currentNoteConsentParameters(body)) ||
          !Number.isSafeInteger(r.issuedAt) ||
          r.issuedAt > now + 1000 ||
          r.issuedAt < now - 15000 ||
          !z.int().positive().safeParse(d.policyVersion).success ||
          !/^[a-f0-9]{64}$/.test(d.policyDigest ?? "") ||
          d.leaseId !== r.leaseId
        )
          throw deny();
        return {
          deadline: Math.min(binding.expiresAt, d.expiresAt),
          decision: d,
        };
      };
      const admission = guard();
      let until = admission.deadline;
      let snapshot: z.infer<typeof snapshotSchema>;
      let approvalDigest: string | undefined;
      const check = () => {
        if (
          env.CRM_WORKFLOW_POSTAPPROVAL_CONSENT_ENABLED !== "1" ||
          env.CRM_WORKFLOW_ASSIGNMENTS_ENABLED !== "1" ||
          env.CRM_WORKFLOW_ASSIGNMENT_BINDINGS_JSON !== bytes ||
          Date.now() >= until
        )
          throw deny();
        guard();
      };
      const validateReview = async () => {
        const { purpose, ...readBody } = structuredClone(body);
        const review = snapshotSchema.parse(
          await readCommittedReview(readBody, {
            deadline: until,
            policyVersion: admission.decision.policyVersion,
            policyDigest: admission.decision.policyDigest,
            issuerRequestId: admission.decision.request.requestId,
          }),
        );
        const now = Date.now();
        if (
          assignmentDigest(review.assignment) !==
            assignmentDigest(body.assignment) ||
          review.connectionId !== body.connectionId ||
          review.originalRunId !== body.originalRunId ||
          review.originalRunRevision !== body.originalRunRevision ||
          review.originalOperationId !== body.assignment.assignmentId ||
          review.runAssignmentId !== body.assignment.assignmentId ||
          review.runAssignmentDigest !== assignmentDigest(body.assignment) ||
          review.runRevision <= body.originalRunRevision ||
          review.jobConnectionId !== binding.connectionId ||
          review.tenant !== binding.tenant ||
          review.workspace !== binding.workspace ||
          review.credentialId !== binding.credentialId ||
          review.runtimeBindingDigest !== binding.runtimeBindingDigest ||
          review.runtimeLeaseId !== binding.runtimeLeaseId ||
          review.policyVersion !== admission.decision.policyVersion ||
          review.policyDigest !== admission.decision.policyDigest ||
          review.reviewExpiresAt <= now ||
          review.readAt > now ||
          now - review.readAt >= maximumProofAgeMs ||
          review.queuedAt > review.readAt ||
          review.queuedAt < binding.approvedAt
        )
          throw deny();
        const stable = workflowPostapprovalApprovalDigest(
          review,
          body.destination,
        );
        if (approvalDigest !== undefined && stable !== approvalDigest)
          throw deny();
        approvalDigest = stable;
        snapshot = review;
        until = Math.min(
          until,
          review.reviewExpiresAt,
          review.readAt + maximumProofAgeMs,
        );
        check();
      };
      await validateReview();
      const key = createPrivateKey(
        env.ROLES_ECOSYSTEM_REQUEST_PRIVATE_KEY ?? "",
      );
      if (key.asymmetricKeyType !== "ed25519") throw deny();
      // This transaction performs source reads only; it never materializes an
      // assignment, grants consent, appends a result, or finishes a task.
      const envelope = await transaction(async (db) => {
        const query = async (q: string, args?: any[]) => {
          check();
          const ms = Math.max(1, until - Date.now());
          await db.query(
            "SELECT set_config('statement_timeout',$1,true),set_config('lock_timeout',$2,true)",
            [ms + "ms", Math.min(ms, 3000) + "ms"],
          );
          const r = await db.query(q, args);
          check();
          return r;
        };
        const admitted = new Proxy(db, {
          get(target, property, receiver) {
            return property === "query"
              ? query
              : Reflect.get(target, property, receiver);
          },
        });
        await query("SELECT pg_advisory_xact_lock_shared(73492017)");
        const source =
          binding.sourceConsent === "selected-tasks"
            ? await selectedTaskAuthority(
                admitted,
                auth.slice(7),
                binding,
                body.assignment.projectId,
              )
            : await workflowAssignmentDatasetAuthority(
                admitted,
                auth.slice(7),
                binding,
                body.assignment.projectId,
              );
        until = Math.min(until, source.deadline);
        check();
        await checkRecordAccess(
          admitted,
          binding.ownerId,
          binding.sourceWorkspace,
          body.assignment.taskId,
        );
        const task = (
          await query(
            "SELECT kind,data,version FROM records WHERE id=$1 AND workspace_id=$2 AND archived_at IS NULL FOR SHARE",
            [body.assignment.taskId, binding.sourceWorkspace],
          )
        ).rows[0];
        if (
          !task ||
          task.kind !== "tasks" ||
          task.version !== body.assignment.taskRevision ||
          task.data.ownerId !== binding.ownerId ||
          task.data.projectId !== body.assignment.projectId ||
          task.data.status !== "Open" ||
          !["AI review", "AI draft"].includes(task.data.category) ||
          task.data.supplierResearch ||
          task.data.supplierPreparation
        )
          throw deny();
        check();
        const issuedAt = Date.now();
        const proof = workflowPostapprovalConsentProof.parse({
          version: 1,
          issuer: "https://crm.bittrees.org",
          audience: "https://mcp.bittrees.org",
          kind: "workflow-note-postapproval-consent",
          purpose: body.purpose,
          originalRunRevision: body.originalRunRevision,
          originalOperationId: body.assignment.assignmentId,
          runRevision: snapshot.runRevision,
          queuedAt: snapshot.queuedAt,
          approvalDigest,
          policyVersion: snapshot.policyVersion,
          policyDigest: snapshot.policyDigest,
          credentialId: binding.credentialId,
          runtimeBindingDigest: binding.runtimeBindingDigest,
          runtimeLeaseId: binding.runtimeLeaseId,
          sourceWindowExpiresAt: binding.expiresAt,
          completeTask: false,
          assignmentDigest: assignmentDigest(body.assignment),
          connectionId: body.connectionId,
          originalRunId: body.originalRunId,
          tenant: binding.tenant,
          workspace: binding.workspace,
          destination: "crm-task-note-only",
          issuedAt,
          expiresAt: Math.min(issuedAt + maximumProofAgeMs, until),
        });
        if (proof.expiresAt <= issuedAt) throw deny();
        return {
          proof,
          signature: sign(
            null,
            Buffer.from(workflowPostapprovalConsentMessage(proof)),
            key,
          ).toString("base64"),
        };
      });
      // Do not return an expired proof or one whose committed approval has
      // changed during the CRM read. This is not remote instant cancellation.
      await validateReview();
      check();
      if (
        envelope.proof.expiresAt <= Date.now() ||
        envelope.proof.expiresAt > until
      )
        throw deny();
      return Response.json(envelope, {
        headers: { "cache-control": "no-store" },
      });
    } catch {
      return Response.json(
        { error: "Current exact CRM note consent required." },
        { status: 403, headers: { "cache-control": "no-store" } },
      );
    }
  };
}
