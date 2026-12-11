import {
  randomUUID,
  createPublicKey,
  createPrivateKey,
  verify,
} from "node:crypto";
import { z } from "zod";
import { transaction } from "./db";
import { membership } from "./service";
import { HttpError, recordSchema } from "./model";
import {
  canonical,
  digest,
  domains,
  freshness,
  publicKeyId,
} from "./work-item-crypto";
import {
  sourceRef,
  requiredRole,
  criteria,
  workRisk,
  workReviewMode,
  workPriority,
  hex,
} from "./work-item-model";
import {
  emitWorkItemEvent,
  workItemView,
  workItemsEnabled,
} from "./work-items";

const CRM = "https://crm.bittrees.org";
const source = z.enum([
  "index",
  "agent",
  "research",
  "news",
  "autonote",
  "bounties",
]);
const stamp = z.iso.datetime({ offset: true });
const origin = z
  .string()
  .max(512)
  .refine((v) => {
    try {
      const u = new URL(v);
      return (
        u.protocol === "https:" &&
        u.origin === v &&
        !u.username &&
        !u.password &&
        v !== CRM
      );
    } catch {
      return false;
    }
  });
export const sourceWorkItem = z
  .strictObject({
    version: z.literal(1),
    workId: z.uuid(),
    revision: z.literal(1).optional(),
    source,
    sourceRef,
    title: z.string().min(1).max(200),
    description: z.string().max(4000),
    workspaceId: z.uuid().optional(),
    projectId: z.uuid().optional(),
    ownerId: z.uuid().optional(),
    requiredRole,
    acceptanceCriteria: criteria,
    riskClass: workRisk,
    reviewMode: workReviewMode,
    priority: workPriority,
    status: z.enum(["open", "assigned"]).optional(),
    evidence: z.array(z.never()).max(0).optional(),
    reviewState: z.literal("pending").optional(),
    dueAt: stamp.nullable().optional(),
    expiresAt: stamp.nullable().optional(),
    dependsOn: z.array(z.uuid()).max(100).optional(),
    parentWorkId: z.uuid().nullable().optional(),
    createdAt: stamp.optional(),
    updatedAt: stamp.optional(),
  })
  .refine(
    (v) =>
      !["external-write", "financial", "governance"].includes(v.riskClass) ||
      v.reviewMode === "human",
  )
  .refine(
    (v) =>
      new Set(v.dependsOn ?? []).size === (v.dependsOn ?? []).length &&
      !(v.dependsOn ?? []).includes(v.workId) &&
      v.parentWorkId !== v.workId,
  );
const sourceEvent = z.strictObject({
  version: z.literal(1),
  eventId: z.uuid(),
  eventType: z.literal("work.created"),
  workId: z.uuid(),
  workRevision: z.literal(1),
  occurredAt: stamp,
  issuer: origin,
  audience: z.literal(CRM),
  payloadDigest: hex,
  payload: z.strictObject({
    workItem: sourceWorkItem,
    autoStart: z.boolean().optional(),
  }),
  issuedAt: z.int().positive(),
  expiresAt: z.int().positive(),
});
const envelope = z.strictObject({
  event: z.unknown(),
  signature: z.string().regex(/^[A-Za-z0-9+/]{86}==$/),
  keyId: hex,
});
export const workSourceMapping = z.strictObject({
  source,
  sourceRef,
  workspaceId: z.uuid(),
  projectId: z.uuid(),
  ownerId: z.uuid(),
});
const mappingsSchema = z.record(origin, z.record(hex, workSourceMapping));
const keysSchema = z.record(origin, z.string().min(1).max(8192));
export const workSourceIntakeEnabled = () =>
  workItemsEnabled() && process.env.CRM_WORK_SOURCE_INTAKE_ENABLED === "1";
const denied = () =>
  new HttpError(403, "Signed source work or exact mapping rejected.");
const conflict = () =>
  new HttpError(
    409,
    "Source event, work identity or mapping changed; reconcile the original receipt.",
  );
function config<T extends z.ZodType>(
  raw: string | undefined,
  schema: T,
): z.output<T> {
  try {
    if (!raw || Buffer.byteLength(raw) > 256000) throw Error();
    return schema.parse(JSON.parse(raw));
  } catch {
    throw new HttpError(503, "Work-source trust or mapping is not configured.");
  }
}
function authenticate(raw: unknown) {
  const keys = config(process.env.WORK_SOURCE_PUBLIC_KEYS_JSON, keysSchema);
  try {
    const packet = envelope.parse(raw);
    const issuer = z.object({ issuer: origin }).parse(packet.event).issuer;
    if (!Object.hasOwn(keys, issuer)) throw Error();
    const pem = keys[issuer];
    if (
      !pem.startsWith("-----BEGIN PUBLIC KEY-----") ||
      packet.keyId !== publicKeyId(pem) ||
      !verify(
        null,
        Buffer.from(domains.event + canonical(packet.event)),
        createPublicKey(pem),
        Buffer.from(packet.signature, "base64"),
      )
    )
      throw Error();
    const event = sourceEvent.parse(packet.event);
    // Signed bytes must not be changed by schema normalization (e.g. trim).
    if (
      canonical(event) !== canonical(packet.event) ||
      event.payloadDigest !== digest(event.payload) ||
      event.workId !== event.payload.workItem.workId
    )
      throw Error();
    freshness(event, 86400000);
    const w = event.payload.workItem;
    if (
      Date.parse(event.occurredAt) > event.issuedAt ||
      (w.createdAt && Date.parse(w.createdAt) > event.issuedAt) ||
      (w.updatedAt && Date.parse(w.updatedAt) > event.issuedAt) ||
      (w.createdAt &&
        w.updatedAt &&
        Date.parse(w.createdAt) > Date.parse(w.updatedAt)) ||
      (w.expiresAt && Date.parse(w.expiresAt) <= Date.now())
    )
      throw Error();
    return { event, signature: packet.signature, keyId: packet.keyId };
  } catch {
    throw denied();
  }
}
export async function intakeSourceWork(raw: unknown) {
  if (!workSourceIntakeEnabled()) throw new HttpError(404, "Not found.");
  const packet = authenticate(raw),
    e = packet.event,
    w = e.payload.workItem;
  const trustBytes = process.env.WORK_SOURCE_PUBLIC_KEYS_JSON,
    mappingBytes = process.env.WORK_SOURCE_MAPPINGS_JSON;
  const mappings = config(mappingBytes, mappingsSchema),
    refDigest = digest(w.sourceRef);
  const mapping =
    Object.hasOwn(mappings, e.issuer) &&
    Object.hasOwn(mappings[e.issuer], refDigest)
      ? mappings[e.issuer][refDigest]
      : null;
  if (
    !mapping ||
    canonical(mapping.sourceRef) !== canonical(w.sourceRef) ||
    mapping.source !== w.source ||
    (w.workspaceId && w.workspaceId !== mapping.workspaceId) ||
    (w.projectId && w.projectId !== mapping.projectId) ||
    (w.ownerId && w.ownerId !== mapping.ownerId) ||
    ("projectId" in w.sourceRef && w.sourceRef.projectId !== mapping.projectId)
  )
    throw denied();
  const privateKey = process.env.CRM_WORK_EVENT_PRIVATE_KEY;
  if (!privateKey)
    throw new HttpError(503, "CRM event signing is not configured.");
  const crmKey = createPublicKey(createPrivateKey(privateKey))
    .export({ type: "spki", format: "pem" })
    .toString();
  if (publicKeyId(crmKey) === packet.keyId) throw denied();
  const eventDigest = digest(packet),
    workDigest = digest({ issuer: e.issuer, payload: e.payload }),
    mappingDigest = digest(mapping);
  try {
    return await transaction(async (db) => {
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,9))", [
        e.eventId,
      ]);
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,10))", [
        e.workId,
      ]);
      // Mapping is admission scope, never an impersonated login or a new grant.
      await membership(mapping.workspaceId, mapping.ownerId, true, true, db);
      const project = (
        await db.query(
          "SELECT id FROM records WHERE id=$1 AND workspace_id=$2 AND kind='projects' AND archived_at IS NULL FOR SHARE",
          [mapping.projectId, mapping.workspaceId],
        )
      ).rows[0];
      if (!project) throw denied();
      const checkCurrent = () => {
        if (
          !workSourceIntakeEnabled() ||
          privateKey !== process.env.CRM_WORK_EVENT_PRIVATE_KEY ||
          (w.expiresAt && Date.parse(w.expiresAt) <= Date.now()) ||
          trustBytes !== process.env.WORK_SOURCE_PUBLIC_KEYS_JSON ||
          mappingBytes !== process.env.WORK_SOURCE_MAPPINGS_JSON
        )
          throw denied();
        try {
          freshness(e, 86400000);
        } catch {
          throw denied();
        }
      };
      checkCurrent();
      const old = (
        await db.query(
          "SELECT issuer,event_digest,work_id,response FROM crm_work_source_events WHERE event_id=$1",
          [e.eventId],
        )
      ).rows[0];
      if (
        old &&
        (old.issuer !== e.issuer ||
          old.event_digest !== eventDigest ||
          old.work_id !== e.workId.toLowerCase())
      )
        throw conflict();
      const registered = (
        await db.query(
          "SELECT * FROM crm_work_items WHERE work_id=$1 FOR UPDATE",
          [e.workId],
        )
      ).rows[0];
      if (registered) {
        if (
          registered.source_issuer !== e.issuer ||
          registered.source_digest !== workDigest ||
          registered.source_mapping_digest !== mappingDigest ||
          registered.workspace_id !== mapping.workspaceId.toLowerCase()
        )
          throw conflict();
        const first =
          old ??
          (
            await db.query(
              "SELECT response FROM crm_work_source_events WHERE event_id=$1",
              [registered.source_event_id],
            )
          ).rows[0];
        if (!first) throw conflict();
        if (!old)
          await db.query(
            "INSERT INTO crm_work_source_events(event_id,issuer,event_digest,work_id,response) VALUES($1,$2,$3,$4,$5)",
            [e.eventId, e.issuer, eventDigest, e.workId, first.response],
          );
        checkCurrent();
        return first.response;
      }
      if (old) throw conflict();
      for (const id of [
        ...(w.dependsOn ?? []),
        ...(w.parentWorkId ? [w.parentWorkId] : []),
      ]) {
        if (
          !(
            await db.query(
              "SELECT work_id FROM crm_work_items WHERE work_id=$1 AND workspace_id=$2",
              [id, mapping.workspaceId],
            )
          ).rowCount
        )
          throw denied();
      }
      const taskId = randomUUID();
      const base = recordSchema.parse({
        name: w.title,
        description: w.description,
        category: "AI review",
        projectId: mapping.projectId,
        ownerId: mapping.ownerId,
      });
      await db.query(
        "INSERT INTO records(id,workspace_id,kind,data) VALUES($1,$2,'tasks',$3)",
        [taskId, mapping.workspaceId, base],
      );
      await db.query(
        "INSERT INTO crm_work_items(work_id,task_id,workspace_id,source_issuer,source_event_id,source_ref,source_digest,source_mapping_digest) VALUES($1,$2,$3,$4,$5,$6,$7,$8)",
        [
          e.workId,
          taskId,
          mapping.workspaceId,
          e.issuer,
          e.eventId,
          w.sourceRef,
          workDigest,
          mappingDigest,
        ],
      );
      const data = recordSchema.parse({
        ...base,
        source: w.source,
        workId: e.workId,
        workflowId: w.requiredRole.workflowId,
        workflowRevision: w.requiredRole.workflowRevision,
        sourceRef: w.sourceRef,
        requiredRole: w.requiredRole,
        acceptanceCriteria: w.acceptanceCriteria,
        riskClass: w.riskClass,
        reviewMode: w.reviewMode,
        priority: w.priority,
        dueAt: w.dueAt ?? null,
        expiresAt: new Date(
          Math.min(
            e.expiresAt,
            w.expiresAt ? Date.parse(w.expiresAt) : e.expiresAt,
          ),
        ).toISOString(),
        dependsOn: w.dependsOn ?? [],
        parentWorkId: w.parentWorkId ?? null,
        autoStart: e.payload.autoStart ?? false,
        status: "assigned",
        evidence: [],
        reviewState: "pending",
      });
      await db.query(
        "SELECT set_config('crm.work_item_write','source-intake-v1',true)",
      );
      const row = (
        await db.query(
          "UPDATE records SET data=$1 WHERE id=$2 RETURNING records.*,(SELECT work_revision FROM crm_work_items WHERE task_id=records.id) AS work_revision",
          [data, taskId],
        )
      ).rows[0];
      const assignedEventId = await emitWorkItemEvent(db, row, "work.assigned");
      const response = {
        taskId,
        ...workItemView(row),
        eventId: assignedEventId,
      };
      await db.query(
        "INSERT INTO crm_work_source_events(event_id,issuer,event_digest,work_id,response) VALUES($1,$2,$3,$4,$5)",
        [e.eventId, e.issuer, eventDigest, e.workId, response],
      );
      await db.query(
        "INSERT INTO audit(workspace_id,actor_id,action,record_id,detail) VALUES($1,$2,'work.source-intake',$3,$4)",
        [
          mapping.workspaceId,
          mapping.ownerId,
          taskId,
          { issuer: e.issuer, sourceEventId: e.eventId, workId: e.workId },
        ],
      );
      checkCurrent();
      return response;
    });
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "23505"
    )
      throw conflict();
    throw error;
  }
}
