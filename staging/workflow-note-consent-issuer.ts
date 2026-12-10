import { createPrivateKey, sign } from "node:crypto";
import { z } from "zod";
import { transaction } from "../lib/db";
import { checkRecordAccess } from "../lib/access";
import {
  configuredWorkflowBindings,
  selectedTaskAuthority,
} from "../lib/workflow-task-consent";
import { workflowAssignmentDatasetAuthority } from "../lib/datasets";
import { guardWorkflowAssignmentSource } from "../lib/workflow-assignment-source-guard.mjs";
import {
  workflowAssignment,
  assignmentDigest,
} from "../lib/workflow-assignment-transport.mjs";
import { canonical } from "../lib/source-handoff/roles-proof.mjs";

// Staged only: no route imports or mounts this factory. The adapter is server
// owned; a caller-supplied review or model proposal is never authority.
const bodySchema = z.strictObject({
  version: z.literal(1),
  connectionId: z.uuid(),
  assignment: workflowAssignment,
  originalRunId: z.uuid(),
  originalRunRevision: z.int().positive(),
  destination: z.literal("crm-task-note-only"),
});
const reviewSchema = bodySchema.extend({
  ownerId: z.uuid(),
  tenant: z.string().min(1).max(128),
  workspace: z.uuid(),
  credentialId: z.string().regex(/^[a-f0-9]{64}$/),
  runtimeBindingDigest: z.string().regex(/^[a-f0-9]{64}$/),
  runtimeLeaseId: z.uuid(),
  operationId: z.uuid(),
  status: z.literal("paused"),
  revoked: z.literal(false),
  completeTask: z.literal(false),
  expiresAt: z.int().positive(),
});
const deny = () =>
  Object.assign(Error("Current exact CRM note consent required."), {
    status: 403,
  });
const maximumBodyBytes = 8000;
async function boundedBody(request: Request) {
  const reader = request.body?.getReader();
  if (!reader) throw deny();
  const bytes = new Uint8Array(maximumBodyBytes);
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength > maximumBodyBytes - length) {
        void reader.cancel().catch(() => undefined);
        throw deny();
      }
      bytes.set(value, length);
      length += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(
    bytes.subarray(0, length),
  );
}
export const workflowNoteConsentMessage = (proof: unknown) =>
  "Bittrees CRM Workflows assignment proof v1\n" + canonical(proof);

export function createWorkflowNoteConsentHandler({
  readPausedReview,
  env = process.env,
}: {
  // Must independently authenticate the existing Workflows source and fetch
  // the current original paused review. No live adapter ships in this stage.
  readPausedReview?: (request: z.infer<typeof bodySchema>) => Promise<unknown>;
  env?: NodeJS.ProcessEnv;
} = {}) {
  return async (request: Request): Promise<Response> => {
    try {
      if (
        env.CRM_WORKFLOW_ASSIGNMENTS_ENABLED !== "1" ||
        env.CRM_WORKFLOW_NOTE_CONSENT_ENABLED !== "1" ||
        !readPausedReview
      )
        return new Response(null, {
          status: 404,
          headers: { "cache-control": "no-store" },
        });
      if (
        request.method !== "POST" ||
        request.headers.has("origin") ||
        request.headers.has("cookie")
      )
        throw deny();
      const auth = request.headers.get("authorization") ?? "";
      if (!/^Bearer [a-f0-9]{64}$/.test(auth)) throw deny();
      const body = bodySchema.parse(JSON.parse(await boundedBody(request)));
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
      const operation = {
        kind: "claim",
        assignmentId: body.assignment.assignmentId,
        operationId: body.assignment.assignmentId,
      };
      const guard = () =>
        guardWorkflowAssignmentSource(binding, operation, headers, {
          rolesKey: env.CRM_WORKFLOW_ROLES_DECISION_PUBLIC_KEY,
          workflowKey: env.CRM_WORKFLOW_LEASE_PUBLIC_KEY,
          kind: "assignment",
        });
      let until = guard().deadline;
      const check = () => {
        if (
          env.CRM_WORKFLOW_NOTE_CONSENT_ENABLED !== "1" ||
          env.CRM_WORKFLOW_ASSIGNMENTS_ENABLED !== "1" ||
          env.CRM_WORKFLOW_ASSIGNMENT_BINDINGS_JSON !== bytes ||
          Date.now() >= until
        )
          throw deny();
        guard();
      };
      const validateReview = async () => {
        const review = reviewSchema.parse(
          await readPausedReview(structuredClone(body)),
        );
        if (
          assignmentDigest(
            Object.fromEntries(
              Object.keys(body).map((k) => [k, (review as any)[k]]),
            ),
          ) !== assignmentDigest(body) ||
          review.operationId !== body.assignment.assignmentId ||
          review.ownerId !== binding.ownerId ||
          review.tenant !== binding.tenant ||
          review.workspace !== binding.workspace ||
          review.credentialId !== binding.credentialId ||
          review.runtimeBindingDigest !== binding.runtimeBindingDigest ||
          review.runtimeLeaseId !== binding.runtimeLeaseId ||
          review.expiresAt <= Date.now()
        )
          throw deny();
        until = Math.min(until, review.expiresAt);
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
        const proof = {
          version: 1,
          issuer: "https://crm.bittrees.org",
          audience: "https://workflow.bittrees.org",
          kind: "workflow-note-consent",
          assignmentDigest: assignmentDigest(body.assignment),
          connectionId: body.connectionId,
          originalRunId: body.originalRunId,
          tenant: binding.tenant,
          workspace: binding.workspace,
          destination: "crm-task-note-only",
          issuedAt,
          expiresAt: Math.min(issuedAt + 5000, until),
        };
        if (proof.expiresAt <= issuedAt) throw deny();
        return {
          proof,
          signature: sign(
            null,
            Buffer.from(workflowNoteConsentMessage(proof)),
            key,
          ).toString("base64"),
        };
      });
      // Do not return an expired proof or one whose trusted paused review has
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
