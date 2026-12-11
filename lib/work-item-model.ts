import { z } from "zod";
export const workStatuses = [
  "open",
  "assigned",
  "in_progress",
  "needs_review",
  "blocked",
  "done",
  "cancelled",
] as const;
export const workStatus = z.enum(workStatuses);
export const workSource = z.enum([
  "crm",
  "agent",
  "bounties",
  "autonote",
  "news",
  "index",
  "research",
  "manual",
]);
export const workRisk = z.enum([
  "internal-draft",
  "internal-write",
  "external-write",
  "financial",
  "governance",
]);
export const workReviewMode = z.enum([
  "agent-reviewer",
  "human",
  "agent+human-sample",
]);
export const workPriority = z.enum(["low", "normal", "high", "urgent"]);
export const hex = z.string().regex(/^[a-f0-9]{64}$/);
export const agentPrincipal = z
  .string()
  .regex(/^agent:[a-f0-9-]{36}$/)
  .refine((v) => z.uuid().safeParse(v.slice(6)).success);
export const personPrincipal = z
  .string()
  .regex(/^person:[a-f0-9-]{36}$/)
  .refine((v) => z.uuid().safeParse(v.slice(7)).success);
export const requiredRole = z.strictObject({
  label: z.string().trim().min(1).max(128),
  resource: z.string().min(1).max(512),
  workflowId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
  workflowRevision: z.int().positive(),
});
export const criterion = z.strictObject({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
  statement: z.string().trim().min(1).max(4000),
  evidenceType: z.enum([
    "source-receipt",
    "citation",
    "exact-outcome",
    "human-decision",
  ]),
  required: z.boolean(),
});
export const criteria = z
  .array(criterion)
  .min(1)
  .max(50)
  .refine((v) => new Set(v.map((c) => c.id)).size === v.length);
export const workEvidence = z.strictObject({
  kind: z.enum([
    "source-receipt",
    "lease",
    "model-run",
    "validator",
    "completion",
  ]),
  operationId: z.uuid(),
  digest: hex,
  at: z.iso.datetime({ offset: true }),
  source: z.enum(["crm", "workflow", "ai", "mcp", "roles"]),
});
const sourceUrl = z.url({ protocol: /^https$/ }).refine((v) => {
  const u = new URL(v);
  return !u.username && !u.password;
});
export const sourceRef = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("task"),
    id: z.uuid(),
    revision: z.int().positive(),
    projectId: z.uuid(),
  }),
  z.strictObject({
    kind: z.literal("index-correction"),
    id: z.uuid(),
    siteId: z.string().regex(/^[a-z0-9-]{1,80}$/),
    pageUrl: sourceUrl,
    contentRevision: hex,
    sourceUrl,
  }),
  z.strictObject({
    kind: z.literal("agent-task"),
    id: z.uuid(),
    projectId: z.uuid(),
    sourceUrl,
  }),
  z.strictObject({
    kind: z.literal("research-contribution"),
    id: z.uuid(),
    publicationId: z.uuid(),
  }),
  z.strictObject({
    kind: z.literal("news-briefing"),
    cid: z.string().min(1).max(128),
    revision: z.int().positive(),
    publicationId: z.uuid(),
  }),
]);
export const reviewState = z.enum(["pending", "accepted", "rejected"]);
export const workDefinition = z
  .strictObject({
    source: workSource,
    requiredRole,
    acceptanceCriteria: criteria,
    riskClass: workRisk,
    reviewMode: workReviewMode,
    priority: workPriority.default("normal"),
    dueAt: z.iso.datetime({ offset: true }).nullable().default(null),
    expiresAt: z.iso.datetime({ offset: true }).nullable().default(null),
    dependsOn: z.array(z.uuid()).max(100).default([]),
    parentWorkId: z.uuid().nullable().default(null),
    autoStart: z.boolean().default(false),
  })
  .refine(
    (v) =>
      !["external-write", "financial", "governance"].includes(v.riskClass) ||
      v.reviewMode === "human",
    "High-risk work requires human review",
  )
  .refine(
    (v) => new Set(v.dependsOn).size === v.dependsOn.length,
    "Duplicate dependencies",
  );
export const workItem = z.strictObject({
  version: z.literal(1),
  workId: z.uuid(),
  revision: z.int().positive(),
  source: workSource,
  sourceRef,
  title: z.string().min(1).max(200),
  description: z.string().max(4000),
  projectId: z.uuid(),
  ownerId: z.uuid(),
  requiredRole,
  acceptanceCriteria: criteria,
  riskClass: workRisk,
  reviewMode: workReviewMode,
  priority: workPriority,
  dueAt: z.iso.datetime({ offset: true }).nullable(),
  expiresAt: z.iso.datetime({ offset: true }).nullable(),
  dependsOn: z.array(z.uuid()).max(100),
  parentWorkId: z.uuid().nullable(),
  status: workStatus,
  evidence: z.array(workEvidence).max(1000),
  reviewState,
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
});
// Additive task data fields. Dedicated work-item operations validate completeness.
// Absent fields on legacy records remain absent; callers may render them as null/empty.
export const workDataFields = {
  workId: z.uuid().optional(),
  workflowId: requiredRole.shape.workflowId.optional(),
  workflowRevision: z.int().positive().optional(),
  requiredRole: requiredRole.optional(),
  acceptanceCriteria: criteria.optional(),
  riskClass: workRisk.optional(),
  reviewMode: workReviewMode.optional(),
  priority: workPriority.optional(),
  dependsOn: z.array(z.uuid()).max(100).optional(),
  parentWorkId: z.uuid().nullable().optional(),
  sourceRef: sourceRef.optional(),
  evidence: z.array(workEvidence).max(1000).optional(),
  reviewState: reviewState.optional(),
  dueAt: z.iso.datetime({ offset: true }).nullable().optional(),
  expiresAt: z.iso.datetime({ offset: true }).nullable().optional(),
  autoStart: z.boolean().optional(),
};
export const criterionResult = z.strictObject({
  criterionId: criterion.shape.id,
  met: z.boolean(),
  evidenceDigest: hex,
});
const decisionScope = {
  version: z.literal(1),
  issuer: z.literal("https://workflow.bittrees.org"),
  audience: z.literal("https://crm.bittrees.org"),
  workId: z.uuid(),
  workRevision: z.int().positive(),
  workflowId: requiredRole.shape.workflowId,
  workflowRevision: z.int().positive(),
  runId: z.uuid(),
  resultDigest: hex,
  evidenceDigest: hex,
  issuedAt: z.int().positive(),
  expiresAt: z.int().positive(),
  keyId: hex,
};
export const workCompletion = z.strictObject({
  ...decisionScope,
  kind: z.literal("work-completion"),
  completedAt: z.iso.datetime({ offset: true }),
});
export const workValidation = z
  .strictObject({
    ...decisionScope,
    kind: z.literal("work-validation"),
    validatorId: z.string().min(1).max(128),
    validatorRevision: z.int().positive(),
    validatorKind: z.enum(["agent-reviewer", "human"]),
    validatorPrincipal: z.union([agentPrincipal, personPrincipal]),
    generatorPrincipal: agentPrincipal,
    decision: z.enum(["accepted", "rejected"]),
    criteriaResults: z.array(criterionResult).min(1).max(50),
    approvalRef: z.string().min(1).max(200).nullable(),
    decidedAt: z.iso.datetime({ offset: true }),
  })
  .refine(
    (v) => v.validatorPrincipal !== v.generatorPrincipal,
    "Generator cannot validate its own result",
  )
  .refine((v) =>
    v.validatorKind === "human"
      ? v.approvalRef !== null && v.validatorPrincipal.startsWith("person:")
      : v.approvalRef === null && v.validatorPrincipal.startsWith("agent:"),
  )
  .refine(
    (v) =>
      new Set(v.criteriaResults.map((r) => r.criterionId)).size ===
      v.criteriaResults.length,
  );
export const workEvent = z.strictObject({
  version: z.literal(1),
  eventId: z.uuid(),
  eventType: z.enum(["work.created", "work.assigned"]),
  workId: z.uuid(),
  workRevision: z.int().positive(),
  occurredAt: z.iso.datetime({ offset: true }),
  issuer: z.literal("https://crm.bittrees.org"),
  audience: z.literal("https://workflow.bittrees.org"),
  payloadDigest: hex,
  payload: z.strictObject({ workItem, autoStart: z.boolean() }),
  issuedAt: z.int().positive(),
  expiresAt: z.int().positive(),
});
export const transitions: Record<
  (typeof workStatuses)[number],
  readonly (typeof workStatuses)[number][]
> = {
  open: ["assigned"],
  assigned: ["in_progress"],
  in_progress: ["needs_review", "blocked", "cancelled"],
  needs_review: ["done", "blocked"],
  blocked: ["needs_review"],
  done: [],
  cancelled: [],
};
