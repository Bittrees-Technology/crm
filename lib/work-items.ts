import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { PoolClient } from "pg";
import { transaction } from "./db";
import { membership } from "./service";
import { checkRecordAccess } from "./access";
import { currentAuthentication, currentUser } from "./auth";
import { HttpError, recordSchema } from "./model";
import {
  workDefinition,
  workItem,
  workStatus,
  workEvidence,
  criterionResult,
  transitions,
  agentPrincipal,
  workEvent,
} from "./work-item-model";
import {
  digest,
  publicKeyId,
  signWorkPayload,
  domains,
  verifyWorkCompletion,
  verifyWorkValidation,
  validatorKeys,
} from "./work-item-crypto";
export const workItemsEnabled = (env = process.env) =>
  env.CRM_WORK_ITEMS_ENABLED === "1";
const enabled = () => {
  if (!workItemsEnabled()) throw new HttpError(404, "Not found.");
};
const conflict = (
  message = "Work item changed; reconcile the original operation.",
) => new HttpError(409, message);
const denied = () =>
  new HttpError(
    403,
    "Current exact work completion and independent validation required.",
  );
const base = { operationId: z.uuid(), recordVersion: z.int().positive() };
const createBody = z.strictObject({
  ...base,
  taskId: z.uuid(),
  definition: workDefinition,
});
const transitionBody = z.strictObject({
  ...base,
  status: workStatus,
  completion: z.unknown().optional(),
  validation: z.unknown().optional(),
});
const humanBody = z.strictObject({
  ...base,
  completion: z.unknown(),
  validatorId: z.string().min(1).max(128),
  validatorRevision: z.int().positive(),
  generatorPrincipal: agentPrincipal,
  decision: z.enum(["accepted", "rejected"]),
  criteriaResults: z
    .array(criterionResult)
    .min(1)
    .max(50)
    .refine((v) => new Set(v.map((r) => r.criterionId)).size === v.length),
});
const iso = (v: unknown) => new Date(v as string).toISOString();
export function workItemView(row: any) {
  const d = row.data;
  const item = workItem.parse({
    version: 1,
    workId: d.workId,
    revision: row.work_revision,
    source: d.source,
    sourceRef: d.sourceRef,
    title: d.name,
    description: d.description,
    projectId: d.projectId,
    ownerId: d.ownerId,
    requiredRole: d.requiredRole,
    acceptanceCriteria: d.acceptanceCriteria,
    riskClass: d.riskClass,
    reviewMode: d.reviewMode,
    priority: d.priority,
    dueAt: d.dueAt,
    expiresAt: d.expiresAt,
    dependsOn: d.dependsOn,
    parentWorkId: d.parentWorkId,
    status: d.status,
    evidence: d.evidence,
    reviewState: d.reviewState,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  });
  return {
    workItem: item,
    recordVersion: z.int().positive().parse(row.version),
    evidence: z.array(workEvidence).parse(d.evidence),
    reviewState: z
      .enum(["pending", "accepted", "rejected"])
      .parse(d.reviewState),
  };
}
async function record(db: PoolClient, w: string, id: string) {
  const r = (
    await db.query(
      "SELECT r.*,x.work_revision FROM crm_work_items x JOIN records r ON r.id=x.task_id AND r.workspace_id=x.workspace_id WHERE x.work_id=$1 AND x.workspace_id=$2 AND r.kind='tasks' AND r.archived_at IS NULL FOR UPDATE OF r",
      [id, w],
    )
  ).rows[0];
  if (!r) throw new HttpError(404, "Work item not found.");
  return r;
}
async function receipt(
  db: PoolClient,
  u: string,
  w: string,
  op: string,
  request: unknown,
) {
  const old = (
    await db.query(
      "SELECT request_digest,response FROM crm_work_item_operations WHERE workspace_id=$1 AND actor_id=$2 AND operation_id=$3",
      [w, u, op],
    )
  ).rows[0];
  if (old && old.request_digest !== digest(request))
    throw conflict("Operation ID already has a different payload.");
  return old?.response;
}
async function mutation<
  T extends { operationId: string; recordVersion: number },
>(
  u: string,
  w: string,
  body: T,
  action: string,
  run: (db: PoolClient) => Promise<any>,
) {
  enabled();
  return transaction(async (db) => {
    await membership(w, u, true, true, db);
    const request = { action, body };
    const old = await receipt(db, u, w, body.operationId, request);
    if (old) return old;
    const response = await run(db);
    await db.query(
      "INSERT INTO crm_work_item_operations(workspace_id,actor_id,operation_id,request_digest,response) VALUES($1,$2,$3,$4,$5)",
      [w, u, body.operationId, digest(request), response],
    );
    return response;
  });
}
async function write(db: PoolClient, row: any, data: any) {
  await db.query("SELECT set_config('crm.work_item_write','v1',true)");
  const r = (
    await db.query(
      "UPDATE records SET data=$1,version=version+1,updated_at=clock_timestamp() WHERE id=$2 AND workspace_id=$3 AND version=$4 RETURNING records.*,(SELECT work_revision FROM crm_work_items WHERE task_id=records.id) AS work_revision",
      [recordSchema.parse(data), row.id, row.workspace_id, row.version],
    )
  ).rows[0];
  if (!r) throw conflict();
  return r;
}
export async function emitWorkItemEvent(
  db: PoolClient,
  row: any,
  type: "work.created" | "work.assigned",
) {
  const key = process.env.CRM_WORK_EVENT_PRIVATE_KEY;
  if (!key) throw new HttpError(503, "Work-event signing is not configured.");
  const now = Date.now(),
    payload = {
      workItem: workItemView(row).workItem,
      autoStart: row.data.autoStart === true,
    };
  const event = workEvent.parse({
    version: 1,
    eventId: randomUUID(),
    eventType: type,
    workId: row.data.workId,
    workRevision: row.work_revision,
    occurredAt: new Date(now).toISOString(),
    issuer: "https://crm.bittrees.org",
    audience: "https://workflow.bittrees.org",
    payloadDigest: digest(payload),
    payload,
    issuedAt: now,
    expiresAt: Math.min(
      now + 86400000,
      row.data.expiresAt
        ? Date.parse(row.data.expiresAt)
        : Number.MAX_SAFE_INTEGER,
    ),
  });
  const envelope = signWorkPayload(event, domains.event, key);
  await db.query(
    "INSERT INTO crm_work_item_outbox(event_id,work_id,work_revision,event_type,envelope) VALUES($1,$2,$3,$4,$5)",
    [event.eventId, event.workId, event.workRevision, type, envelope],
  );
  return event.eventId;
}
function current(row: any, recordVersion: number) {
  if (row.version !== recordVersion) throw conflict();
  if (row.data.expiresAt && Date.parse(row.data.expiresAt) <= Date.now())
    throw conflict("Work-item approval window expired.");
}
async function dependencies(db: PoolClient, w: string, ids: string[]) {
  for (const id of ids) {
    const r = (
      await db.query(
        "SELECT r.data->>'status' AS status FROM crm_work_items x JOIN records r ON r.id=x.task_id WHERE x.work_id=$1 AND x.workspace_id=$2 AND r.archived_at IS NULL",
        [id, w],
      )
    ).rows[0];
    if (!r)
      throw new HttpError(
        400,
        "Dependency or parent is outside this workspace.",
      );
  }
}
export async function createWorkItem(u: string, w: string, raw: unknown) {
  enabled();
  const body = createBody.parse(raw);
  return mutation(u, w, body, "work.create", async (db) => {
    const row = (
      await db.query(
        "SELECT * FROM records WHERE id=$1 AND workspace_id=$2 AND kind='tasks' AND archived_at IS NULL FOR UPDATE",
        [body.taskId, w],
      )
    ).rows[0];
    if (!row) throw new HttpError(404, "Task not found.");
    if (row.version !== body.recordVersion) throw conflict();
    if (row.data.workId)
      throw conflict("This task already has a permanent work ID.");
    if (
      row.data.status !== "Open" ||
      row.data.supplierResearch ||
      row.data.supplierPreparation
    )
      throw conflict("Only an ordinary open task can become a work item.");
    const project = z.uuid().parse(row.data.projectId);
    z.uuid().parse(row.data.ownerId);
    if (
      !(
        await db.query(
          "SELECT id FROM records WHERE id=$1 AND workspace_id=$2 AND kind='projects' AND archived_at IS NULL",
          [project, w],
        )
      ).rowCount
    )
      throw new HttpError(400, "Current source project required.");
    const d = body.definition;
    if (d.expiresAt && Date.parse(d.expiresAt) <= Date.now())
      throw conflict("Work-item approval window expired.");
    await dependencies(db, w, [
      ...d.dependsOn,
      ...(d.parentWorkId ? [d.parentWorkId] : []),
    ]);
    const workId = randomUUID();
    await db.query(
      "INSERT INTO crm_work_items(work_id,task_id,workspace_id) VALUES($1,$2,$3)",
      [workId, row.id, w],
    );
    const updated = await write(db, row, {
      ...row.data,
      ...d,
      workId,
      workflowId: d.requiredRole.workflowId,
      workflowRevision: d.requiredRole.workflowRevision,
      sourceRef: {
        kind: "task",
        id: row.id,
        revision: row.version,
        projectId: project,
      },
      evidence: [],
      reviewState: "pending",
      status: "open",
    });
    const eventId = await emitWorkItemEvent(db, updated, "work.created");
    return { ...workItemView(updated), eventId };
  });
}
export async function readWorkItem(u: string, w: string, id: string) {
  enabled();
  z.uuid().parse(id);
  return transaction(async (db) => {
    await membership(w, u, false, false, db);
    const row = await record(db, w, id);
    await checkRecordAccess(db, u, w, row.id);
    return workItemView(row);
  });
}
export async function readWorkOutbox(
  u: string,
  w: string,
  after = "0",
  limit = 100,
) {
  enabled();
  z.string()
    .regex(/^[0-9]{1,19}$/)
    .parse(after);
  z.int().min(1).max(100).parse(limit);
  return transaction(async (db) => {
    await membership(w, u, false, true, db);
    const rows = (
      await db.query(
        'SELECT sequence::text,event_id AS "eventId",envelope FROM crm_work_item_outbox WHERE work_id IN (SELECT work_id FROM crm_work_items WHERE workspace_id=$1) AND sequence>$2::bigint ORDER BY sequence LIMIT $3',
        [w, after, limit],
      )
    ).rows;
    return {
      events: rows,
      nextAfter: rows.at(-1)?.sequence ?? after,
      deliveryEnabled: false,
    };
  });
}
const tuple = (v: any) => ({
  workId: v.workId,
  workRevision: v.workRevision,
  workflowId: v.workflowId,
  workflowRevision: v.workflowRevision,
  runId: v.runId,
  resultDigest: v.resultDigest,
  evidenceDigest: v.evidenceDigest,
});
function exact(row: any, e: any) {
  if (
    e.workId !== row.data.workId ||
    e.workRevision !== row.work_revision ||
    e.workflowId !== row.data.workflowId ||
    e.workflowRevision !== row.data.workflowRevision
  )
    throw denied();
}
function criteriaCheck(row: any, v: any) {
  const expected = row.data.acceptanceCriteria as {
    id: string;
    required: boolean;
  }[];
  if (
    v.criteriaResults.length !== expected.length ||
    v.criteriaResults.some(
      (r: any) => !expected.some((e) => e.id === r.criterionId),
    )
  )
    throw denied();
  if (
    v.decision === "accepted" &&
    expected.some(
      (e) =>
        e.required &&
        !v.criteriaResults.find((r: any) => r.criterionId === e.id)?.met,
    )
  )
    throw denied();
  if (
    ["external-write", "financial", "governance"].includes(
      row.data.riskClass,
    ) ||
    row.data.reviewMode === "human"
  )
    if (v.validatorKind !== "human") throw denied();
  // Sampling policy is deliberately conservative until a reviewed sampler exists.
  if (
    row.data.reviewMode === "agent+human-sample" &&
    v.validatorKind !== "human"
  )
    throw denied();
}
function completion(raw: unknown) {
  try {
    return verifyWorkCompletion(
      raw,
      process.env.WORKFLOW_WORK_EVENT_PUBLIC_KEY ?? "",
    );
  } catch {
    throw denied();
  }
}
function validation(raw: unknown) {
  try {
    return verifyWorkValidation(
      raw,
      validatorKeys(process.env.WORK_VALIDATOR_PUBLIC_KEYS_JSON),
    );
  } catch {
    throw denied();
  }
}
async function approval(db: PoolClient, row: any, v: any) {
  if (v.validatorKind !== "human") return;
  const a = (
    await db.query(
      "SELECT * FROM crm_work_human_approvals WHERE approval_ref::text=$1 AND work_id=$2 AND work_revision=$3 FOR SHARE",
      [v.approvalRef, row.data.workId, row.work_revision],
    )
  ).rows[0];
  if (
    !a ||
    a.record_version !== row.version ||
    a.validator_id !== v.validatorId ||
    a.validator_revision !== v.validatorRevision ||
    a.principal !== v.validatorPrincipal ||
    a.generator_principal !== v.generatorPrincipal ||
    a.decision !== v.decision ||
    a.tuple_digest !== digest(tuple(v)) ||
    a.criteria_digest !== digest(v.criteriaResults) ||
    Date.parse(v.decidedAt) < new Date(a.approved_at).getTime() ||
    v.issuedAt < new Date(a.approved_at).getTime() ||
    v.expiresAt > new Date(a.expires_at).getTime() ||
    new Date(a.expires_at).getTime() <= Date.now()
  )
    throw denied();
}
async function saveDecision(
  db: PoolClient,
  row: any,
  kind: "completion" | "validation",
  envelope: any,
) {
  const e = envelope.event,
    hash = digest(envelope),
    id = kind === "validation" ? e.validatorId : "",
    revision = kind === "validation" ? e.validatorRevision : 0;
  const old = (
    await db.query(
      "SELECT decision_digest FROM crm_work_item_decisions WHERE work_id=$1 AND work_revision=$2 AND kind=$3 AND validator_id=$4 AND validator_revision=$5",
      [row.data.workId, row.work_revision, kind, id, revision],
    )
  ).rows[0];
  if (old) {
    if (old.decision_digest !== hash)
      throw conflict("A signed decision cannot be replaced or extended.");
    return;
  }
  await db.query(
    "INSERT INTO crm_work_item_decisions(work_id,work_revision,kind,validator_id,validator_revision,decision_digest,envelope,run_id,result_digest,evidence_digest,decision,validator_principal,generator_principal,valid_until,record_version) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,to_timestamp($14/1000.0),$15)",
    [
      row.data.workId,
      row.work_revision,
      kind,
      id,
      revision,
      hash,
      envelope,
      e.runId,
      e.resultDigest,
      e.evidenceDigest,
      e.decision ?? null,
      e.validatorPrincipal ?? null,
      e.generatorPrincipal ?? null,
      e.expiresAt,
      row.version,
    ],
  );
}
export async function transitionWorkItem(
  u: string,
  w: string,
  id: string,
  raw: unknown,
) {
  enabled();
  z.uuid().parse(id);
  const body = transitionBody.parse(raw);
  return mutation(u, w, body, "work.transition:" + id, async (db) => {
    const row = await record(db, w, id);
    current(row, body.recordVersion);
    const d = row.data;
    let c: any, v: any;
    const evidence = [...d.evidence];
    let state = d.reviewState;
    if (body.status === "done") {
      if (!body.completion || !body.validation) throw denied();
      c = completion(body.completion);
      v = validation(body.validation);
      exact(row, c.event);
      exact(row, v.event);
      if (
        d.status !== "needs_review" ||
        v.event.decision !== "accepted" ||
        digest(tuple(c.event)) !== digest(tuple(v.event))
      )
        throw denied();
      criteriaCheck(row, v.event);
      await approval(db, row, v.event);
      await saveDecision(db, row, "completion", c);
      await saveDecision(db, row, "validation", v);
      evidence.push({
        kind: "completion",
        operationId: body.operationId,
        digest: digest(c),
        at: new Date().toISOString(),
        source: "workflow",
      });
      state = "accepted";
    } else if (body.validation) {
      if (body.completion) throw denied();
      v = validation(body.validation);
      exact(row, v.event);
      criteriaCheck(row, v.event);
      await approval(db, row, v.event);
      if (
        v.event.decision !== "rejected" ||
        !["needs_review", "blocked"].includes(body.status) ||
        !["in_progress", "needs_review", "blocked"].includes(d.status)
      )
        throw denied();
      await saveDecision(db, row, "validation", v);
      state = "rejected";
    } else {
      if (
        body.completion ||
        !transitions[d.status as keyof typeof transitions]?.includes(
          body.status,
        )
      )
        throw conflict("Invalid work-item status transition.");
      if (body.status === "assigned")
        for (const dep of d.dependsOn) {
          const other = await record(db, w, dep);
          if (other.data.status !== "done")
            throw conflict("Required dependency is not done.");
        }
      if (body.status === "needs_review") state = "pending";
    }
    if (v)
      evidence.push({
        kind: "validator",
        operationId: body.operationId,
        digest: digest(v),
        at: new Date().toISOString(),
        source: "workflow",
      });
    const updated = await write(db, row, {
      ...d,
      status: body.status,
      reviewState: state,
      evidence,
    });
    const eventId =
      body.status === "assigned"
        ? await emitWorkItemEvent(db, updated, "work.assigned")
        : undefined;
    return { ...workItemView(updated), ...(eventId ? { eventId } : {}) };
  });
}
// Authenticated CRM source operation. It records an approval reference only;
// the independent human approval service signs the contract validation event.
export async function approveWorkHuman(
  req: Request,
  w: string,
  id: string,
  raw: unknown,
) {
  enabled();
  const human = await currentUser(req),
    authentication = await currentAuthentication(req);
  if (
    !human ||
    !authentication ||
    Date.now() - authentication.authTime > 900000
  )
    throw new HttpError(401, "Fresh authenticated human session required.");
  z.uuid().parse(id);
  const body = humanBody.parse(raw);
  return mutation(
    human.id,
    w,
    body,
    "work.human-approval:" + id,
    async (db) => {
      const row = await record(db, w, id);
      current(row, body.recordVersion);
      if (!["needs_review", "blocked"].includes(row.data.status))
        throw conflict("Work item is not awaiting human review.");
      const c = completion(body.completion);
      exact(row, c.event);
      const keys = validatorKeys(process.env.WORK_VALIDATOR_PUBLIC_KEYS_JSON);
      if (!Object.hasOwn(keys, body.validatorId)) throw denied();
      publicKeyId(keys[body.validatorId]);
      const candidate = {
        ...c.event,
        ...body,
        validatorKind: "human",
        validatorPrincipal: "person:" + human.id,
      };
      criteriaCheck(row, candidate);
      const old = (
        await db.query(
          "SELECT approval_ref FROM crm_work_human_approvals WHERE work_id=$1 AND work_revision=$2 AND validator_id=$3 AND validator_revision=$4",
          [id, row.work_revision, body.validatorId, body.validatorRevision],
        )
      ).rows[0];
      if (old)
        throw conflict(
          "This review revision already has a human approval; reconcile its original operation.",
        );
      const approvalRef = randomUUID(),
        expiresAt = Date.now() + 300000;
      await db.query(
        "INSERT INTO crm_work_human_approvals(approval_ref,work_id,work_revision,validator_id,validator_revision,principal,generator_principal,tuple_digest,decision,criteria_digest,expires_at,record_version) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,to_timestamp($11/1000.0),$12)",
        [
          approvalRef,
          id,
          row.work_revision,
          body.validatorId,
          body.validatorRevision,
          "person:" + human.id,
          body.generatorPrincipal,
          digest(tuple(c.event)),
          body.decision,
          digest(body.criteriaResults),
          expiresAt,
          row.version,
        ],
      );
      return {
        approvalRef,
        workId: id,
        workRevision: row.work_revision,
        recordVersion: row.version,
        validatorId: body.validatorId,
        validatorRevision: body.validatorRevision,
        validatorPrincipal: "person:" + human.id,
        expiresAt,
      };
    },
  );
}
