import type { WorkflowNoteReadContext } from "./workflow-note-consent-body";
import { z } from "zod";
import { workflowAssignmentSourceBinding } from "../lib/workflow-assignment-source-guard.mjs";
import { configuredWorkflowBindings } from "../lib/workflow-task-consent";
import { assignmentDigest } from "../lib/workflow-assignment-transport.mjs";
import {
  DECISION_ENDPOINT,
  verifyDecision,
} from "../lib/source-handoff/roles-proof.mjs";
import { createWorkflowNoteConsentHandler } from "./workflow-note-consent-issuer";
import {
  createWorkflowPostapprovalConsentHandler,
  type WorkflowPostapprovalConsentInput,
} from "./workflow-postapproval-consent-issuer";

const WORKFLOWS_ORIGIN = "https://workflow.bittrees.org";
const maxBytes = 8000;
const maxReadMs = 2000;
const purposes = {
  paused: "workflow_crm_paused_note_readback",
  committed: "workflow_crm_task",
} as const;
type Phase = keyof typeof purposes;
type ReadBody = Omit<WorkflowPostapprovalConsentInput, "purpose">;
const pinSchema = z.strictObject({
  binding: workflowAssignmentSourceBinding.refine(
    (b) =>
      !b.completeTask &&
      b.sourceConsent === "selected-tasks" &&
      b.assignments.length === 1,
  ),
  originalRunId: z.uuid(),
  originalRunRevision: z.int().positive(),
});

type Ports = {
  // Gateway deployment, not a global fetch fallback. It must authenticate the
  // pinned private Workflows destination and honor AbortSignal and redirect:error.
  requestFromPrivateWorkflows: (
    url: string,
    init: RequestInit,
  ) => Promise<Response>;
  // Delivers a NEW decision for this distinct read purpose via the private host.
  readDecision: (input: {
    phase: Phase;
    body: ReadBody;
    parameters: {
      tool: string;
      arguments: {
        connectionId: string;
        workflowId: string;
        assignmentDigest: string;
      };
    };
    deadline: number;
    signal: AbortSignal;
  }) => Promise<string>;
  // Distinct, CRM-owned Workflows read credential. Never the incoming CRM bearer.
  workflowsReadBearer: string;
};

const unavailable = () =>
  new Error("Current exact CRM note readback is unavailable.");
const noStore = (status: number) =>
  new Response(null, { status, headers: { "cache-control": "no-store" } });

async function underAbort<T>(
  signal: AbortSignal,
  act: () => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  let abort = () => {};
  try {
    return await Promise.race([
      new Promise<T>((_, reject) => {
        abort = () => reject(unavailable());
        signal.addEventListener("abort", abort, { once: true });
      }),
      Promise.resolve().then(() => {
        signal.throwIfAborted();
        return act();
      }),
    ]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

async function readBoundedJson(
  response: Response,
  signal: AbortSignal,
): Promise<unknown> {
  const length = response.headers.get("content-length");
  if (
    (length !== null && (!/^\d+$/.test(length) || Number(length) > maxBytes)) ||
    !/^application\/json(?:\s*;|$)/i.test(
      response.headers.get("content-type") ?? "",
    )
  ) {
    void response.body?.cancel().catch(() => {});
    throw unavailable();
  }
  if (!response.body) throw unavailable();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let count = 0,
    done = false;
  try {
    while (!done) {
      const step = await underAbort(signal, () => reader.read());
      done = step.done;
      if (step.value) {
        count += step.value.byteLength;
        if (count > maxBytes) throw unavailable();
        chunks.push(step.value);
      }
    }
    return JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)),
    );
  } finally {
    if (!done) void reader.cancel().catch(() => {});
  }
}

/** Unmounted CRM host composition: two exact-handlers for one selected task.
 * Never imports into Next routes, creates credentials, or uses global fetch. */
export function createPrivateWorkflowNoteIssuerHost({
  env = process.env,
  pin: rawPin,
  ports,
}: { env?: NodeJS.ProcessEnv; pin?: unknown; ports?: Ports } = {}) {
  const pin = pinSchema.safeParse(rawPin);
  const carrier = ports?.workflowsReadBearer;
  const expectedKey = env.CRM_WORKFLOW_ROLES_DECISION_PUBLIC_KEY;
  const expectedBindings = env.CRM_WORKFLOW_ASSIGNMENT_BINDINGS_JSON;
  const exactPin = (() => {
    if (!pin.success || !expectedBindings) return false;
    try {
      const found = configuredWorkflowBindings(expectedBindings).filter(
        (b) => b.connectionId === pin.data.binding.connectionId,
      );
      return (
        found.length === 1 &&
        assignmentDigest(found[0]) === assignmentDigest(pin.data.binding)
      );
    } catch {
      return false;
    }
  })();
  const configured = (phase: Phase) =>
    exactPin &&
    env.CRM_WORKFLOW_PRIVATE_NOTE_HOST_ENABLED === "1" &&
    env.CRM_WORKFLOW_ASSIGNMENTS_ENABLED === "1" &&
    env[
      phase === "paused"
        ? "CRM_WORKFLOW_NOTE_CONSENT_ENABLED"
        : "CRM_WORKFLOW_POSTAPPROVAL_CONSENT_ENABLED"
    ] === "1" &&
    !!expectedKey &&
    expectedKey === env.CRM_WORKFLOW_ROLES_DECISION_PUBLIC_KEY &&
    !!expectedBindings &&
    expectedBindings === env.CRM_WORKFLOW_ASSIGNMENT_BINDINGS_JSON;
  const requestReadback = ports?.requestFromPrivateWorkflows,
    acquireDecision = ports?.readDecision;
  const handlers = (phase: Phase) => async (request: Request) => {
    if (
      !configured(phase) ||
      !pin.success ||
      !requestReadback ||
      !acquireDecision ||
      !carrier ||
      !/^[A-Za-z0-9_.~-]{32,512}$/.test(carrier)
    )
      return noStore(404);
    if (
      request.headers.get("authorization") === `Bearer ${carrier}` ||
      new URL(request.url).search ||
      request.signal.aborted
    )
      return noStore(403);
    const { binding, originalRunId, originalRunRevision } = pin.data;
    const seen = new Set<string>();
    const readReview = async (
      body: ReadBody,
      context: WorkflowNoteReadContext,
    ) => {
      const now = Date.now(),
        deadline = Math.min(
          binding.expiresAt,
          context.deadline,
          now + maxReadMs,
        );
      const digest = assignmentDigest(binding.assignments[0]);
      if (
        !configured(phase) ||
        !Number.isSafeInteger(deadline) ||
        deadline <= now ||
        binding.approvedAt > now ||
        body.connectionId !== binding.connectionId ||
        body.originalRunId !== originalRunId ||
        body.originalRunRevision !== originalRunRevision ||
        assignmentDigest(body.assignment) !== digest
      )
        throw unavailable();
      if (seen.size >= 2) throw unavailable();
      const signal = AbortSignal.any([
        request.signal,
        AbortSignal.timeout(deadline - now),
      ]);
      const assertCurrent = () => {
        if (signal.aborted || deadline <= Date.now() || !configured(phase))
          throw unavailable();
      };
      const parameters = {
        tool: purposes[phase],
        arguments: {
          connectionId: binding.connectionId,
          workflowId: body.assignment.workflowId,
          assignmentDigest: digest,
        },
      };
      const encoded = await underAbort(signal, () =>
        acquireDecision({
          phase,
          body: structuredClone(body),
          parameters: structuredClone(parameters),
          deadline,
          signal,
        }),
      );
      assertCurrent();
      if (
        typeof encoded !== "string" ||
        !/^[A-Za-z0-9_-]{1,16384}$/.test(encoded)
      )
        throw unavailable();
      const envelope = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(
          Buffer.from(encoded, "base64url"),
        ),
      );
      const r = envelope?.decision?.request,
        checkedAt = Date.now();
      const decision = verifyDecision(envelope, r, expectedKey, checkedAt);
      if (
        !decision.allowed ||
        decision.expiresAt <= decision.checkedAt ||
        !z.int().positive().safeParse(decision.policyVersion).success ||
        !/^[a-f0-9]{64}$/.test(decision.policyDigest ?? "") ||
        !z.uuid().safeParse(r.requestId).success ||
        seen.has(r.requestId) ||
        r.requestId === context.issuerRequestId ||
        decision.policyVersion !== context.policyVersion ||
        decision.policyDigest !== context.policyDigest ||
        r.version !== 1 ||
        r.source !== "mcp.bittrees.org" ||
        r.audience !== DECISION_ENDPOINT ||
        r.delegationId !== null ||
        r.leaseId !== binding.runtimeLeaseId ||
        decision.leaseId !== r.leaseId ||
        r.principal !== binding.principal ||
        r.tenant !== binding.tenant ||
        r.workspace !== binding.workspace ||
        r.credentialId !== binding.credentialId ||
        r.runtimeBindingDigest !== binding.runtimeBindingDigest ||
        r.action !== "workflow:claim" ||
        r.stage !== "execute" ||
        r.project !== "workflow" ||
        r.resource !== "workflow:" + body.assignment.workflowId ||
        r.operationId !== body.assignment.assignmentId ||
        r.parametersDigest !== assignmentDigest(parameters) ||
        !Number.isSafeInteger(r.issuedAt) ||
        r.issuedAt < checkedAt - 15000 ||
        r.issuedAt > checkedAt + 1000
      )
        throw unavailable();
      seen.add(r.requestId);
      const sourceDeadline = Math.min(deadline, decision.expiresAt);
      if (sourceDeadline <= Date.now()) throw unavailable();
      const sourceSignal = AbortSignal.any([
        signal,
        AbortSignal.timeout(Math.max(1, sourceDeadline - Date.now())),
      ]);
      const url = `${WORKFLOWS_ORIGIN}/api/task-runs/${originalRunId}/note-review/${phase}`;
      const response = await underAbort(sourceSignal, () =>
        requestReadback(url, {
          method: "POST",
          headers: {
            authorization: `Bearer ${carrier}`,
            "x-bittrees-roles-decision": encoded,
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
          credentials: "omit",
          redirect: "error",
          cache: "no-store",
          signal: sourceSignal,
        }),
      );
      assertCurrent();
      if (!response.ok || response.redirected || response.url !== url) {
        void response.body?.cancel().catch(() => {});
        throw unavailable();
      }
      const value = await readBoundedJson(response, sourceSignal);
      const cutoff =
        value && typeof value === "object"
          ? (value as Record<string, unknown>)[
              phase === "paused" ? "expiresAt" : "reviewExpiresAt"
            ]
          : null;
      assertCurrent();
      if (
        sourceDeadline <= Date.now() ||
        typeof cutoff !== "number" ||
        !Number.isSafeInteger(cutoff) ||
        cutoff > decision.expiresAt ||
        cutoff <= Date.now()
      )
        throw unavailable();
      return value;
    };
    const handle =
      phase === "paused"
        ? createWorkflowNoteConsentHandler({
            env,
            readPausedReview: readReview,
          })
        : createWorkflowPostapprovalConsentHandler({
            env,
            readCommittedReview: readReview,
          });
    const response = await handle(request);
    return configured(phase) && !request.signal.aborted
      ? response
      : noStore(403);
  };
  return { paused: handlers("paused"), committed: handlers("committed") };
}
