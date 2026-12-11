import { z } from "zod";
import { transaction } from "./db";
import { membership, saveRecordInTransaction } from "./service";
import { HttpError, recordSchema, type CrmRecord } from "./model";
import { digest } from "./work-item-crypto";
import {
  vendorAcceptance,
  vendorHostname,
  vendorResearchSchema,
} from "./vendor-research-model";

export const mercadoProjectId = "849ce3b6-614f-4512-b18c-2ec1871eaec0";
export const vendorInventorySchema = z
  .object({
    count: z.literal(58),
    projectId: z.literal(mercadoProjectId),
    tasks: z
      .array(z.object({ id: z.uuid(), version: z.number().int().positive() }))
      .length(58),
  })
  .refine(
    (v) => new Set(v.tasks.map((t) => t.id)).size === 58,
    "Expected 58 unique task IDs.",
  );
const scopeSchema = z.strictObject({
  actorId: z.uuid(),
  workspaceId: z.uuid(),
  ownerId: z.uuid(),
});
type Scope = z.infer<typeof scopeSchema>;
type Snapshot = Pick<
  CrmRecord,
  "id" | "kind" | "data" | "version" | "archived_at"
>;

export function deriveVendorResearch(task: Snapshot, organization: Snapshot) {
  const d = task.data;
  if (
    task.kind !== "tasks" ||
    task.archived_at ||
    d.status !== "Open" ||
    d.category !== "Vendor" ||
    d.source !== "AI research" ||
    d.projectId ||
    d.vendorResearch ||
    d.workId ||
    "supplierResearch" in d ||
    "supplierPreparation" in d
  )
    throw new HttpError(
      409,
      "Expected an unarchived, unlinked Open Vendor / AI research task.",
    );
  if (
    organization.kind !== "organizations" ||
    organization.archived_at ||
    !d.organizationId ||
    d.organizationId !== organization.id ||
    !organization.data.name.trim()
  )
    throw new HttpError(
      409,
      "A current linked organization in the same workspace is required.",
    );
  const vendorName = organization.data.name.trim();
  // The title's vendor label is display text only. Organization identity/name
  // always comes from the current linked record, never this prefix.
  const prefix = /^(?:[^:]+: verify |Verify dealer terms: )/i.exec(d.name)?.[0];
  if (!prefix)
    throw new HttpError(
      409,
      "Task name has no recognized vendor verification prefix.",
    );
  const match = /(?:^|\n)Unresolved:[ \t]*([^\r\n]+)/.exec(d.description);
  if (!match)
    throw new HttpError(409, "The task needs an explicit Unresolved: line.");
  const unresolved = match[1]
    .split(/[,;]\s*/)
    .map((s) => s.trim().replace(/\.$/, ""))
    .filter(Boolean);
  return vendorResearchSchema.parse({
    kind: "vendor-verification",
    version: 1,
    organizationId: organization.id,
    vendorName,
    productName: d.name.slice(prefix.length).trim(),
    homepage: d.website,
    approvedHosts: [vendorHostname(d.website)],
    unresolved,
    acceptance: vendorAcceptance,
  });
}

function fingerprint(row: Snapshot) {
  return digest({
    id: row.id,
    kind: row.kind,
    data: recordSchema.parse(row.data),
    version: row.version,
    archivedAt: row.archived_at ?? null,
  });
}
const planRowSchema = z.strictObject({
  taskId: z.uuid(),
  organizationId: z.uuid(),
  vendorName: z.string(),
  recordVersion: z.number().int().positive(),
  taskDigest: z.string().regex(/^[a-f0-9]{64}$/),
  organizationDigest: z.string().regex(/^[a-f0-9]{64}$/),
  changes: z.strictObject({
    projectId: z.literal(mercadoProjectId),
    category: z.literal("AI review"),
    vendorResearch: vendorResearchSchema,
  }),
});
const reportBodySchema = z.strictObject({
  schema: z.literal("crm-reviewed-vendor-link.v1"),
  mode: z.literal("dry-run"),
  scope: scopeSchema,
  inventory: vendorInventorySchema,
  groups: z.array(
    z.strictObject({
      organizationId: z.uuid(),
      vendorName: z.string(),
      tasks: z.array(planRowSchema),
    }),
  ),
  refused: z.array(z.strictObject({ taskId: z.uuid(), reason: z.string() })),
  alreadyLinked: z.array(z.uuid()),
  counts: z.strictObject({
    requested: z.literal(58),
    planned: z.number().int(),
    refused: z.number().int(),
    alreadyLinked: z.number().int(),
  }),
});
export const vendorReportSchema = reportBodySchema.extend({
  reportDigest: z.string().regex(/^[a-f0-9]{64}$/),
});
export type VendorLinkReport = z.infer<typeof vendorReportSchema>;

/** No API/MCP endpoint or background delivery. Caller supplies an existing operator context. */
export async function reviewVendorLinks(
  scopeInput: Scope,
  inventoryInput: unknown,
): Promise<VendorLinkReport> {
  const scope = scopeSchema.parse(scopeInput),
    inventory = vendorInventorySchema.parse(inventoryInput);
  return transaction(async (db) => {
    await db.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
    await membership(scope.workspaceId, scope.actorId, false, true, db);
    if (
      (
        await db.query(
          "SELECT scope_ids FROM members WHERE workspace_id=$1 AND user_id=$2",
          [scope.workspaceId, scope.actorId],
        )
      ).rows[0].scope_ids !== null
    )
      throw new HttpError(
        403,
        "Batch review requires existing whole-workspace owner access.",
      );
    const project = (
      await db.query(
        "SELECT kind,archived_at,data FROM records WHERE id=$1 AND workspace_id=$2",
        [mercadoProjectId, scope.workspaceId],
      )
    ).rows[0];
    if (
      !project ||
      project.kind !== "projects" ||
      project.archived_at ||
      project.data.name !== "Mercado"
    )
      throw new HttpError(
        409,
        "The reviewed Mercado project is missing or changed.",
      );
    const tasks = (
      await db.query<Snapshot>(
        "SELECT * FROM records WHERE workspace_id=$1 AND id=ANY($2::uuid[]) ORDER BY id",
        [scope.workspaceId, inventory.tasks.map((t) => t.id)],
      )
    ).rows;
    const organizations = (
      await db.query<Snapshot>(
        "SELECT * FROM records WHERE workspace_id=$1 AND id=ANY($2::uuid[]) ORDER BY id",
        [
          scope.workspaceId,
          [...new Set(tasks.map((t) => t.data.organizationId).filter(Boolean))],
        ],
      )
    ).rows;
    const groups: VendorLinkReport["groups"] = [],
      refused: VendorLinkReport["refused"] = [],
      alreadyLinked: string[] = [];
    for (const expected of inventory.tasks) {
      const task = tasks.find((t) => t.id === expected.id);
      try {
        if (!task) throw Error("Task not found in the selected workspace.");
        if (task.data.ownerId !== scope.ownerId)
          throw Error("Task owner differs from the reviewed owner.");
        if (task.data.vendorResearch) {
          refused.push({
            taskId: task.id,
            reason: "Already linked; never overwritten.",
          });
          alreadyLinked.push(task.id);
          continue;
        }
        if (task.version !== expected.version)
          throw Error(
            "Inventory version conflict; refresh and review the changed task.",
          );
        const org = organizations.find(
          (o) => o.id === task.data.organizationId,
        );
        if (!org)
          throw Error("Linked organization missing in selected workspace.");
        const research = deriveVendorResearch(task, org);
        let group = groups.find((g) => g.organizationId === org.id);
        if (!group) {
          group = {
            organizationId: org.id,
            vendorName: org.data.name.trim(),
            tasks: [],
          };
          groups.push(group);
        }
        group.tasks.push({
          taskId: task.id,
          organizationId: org.id,
          vendorName: group.vendorName,
          recordVersion: task.version,
          taskDigest: fingerprint(task),
          organizationDigest: fingerprint(org),
          changes: {
            projectId: mercadoProjectId,
            category: "AI review",
            vendorResearch: research,
          },
        });
      } catch (e) {
        refused.push({
          taskId: expected.id,
          reason: e instanceof Error ? e.message : "Invalid task.",
        });
      }
    }
    groups.sort((a, b) => a.vendorName.localeCompare(b.vendorName));
    const body = reportBodySchema.parse({
      schema: "crm-reviewed-vendor-link.v1",
      mode: "dry-run",
      scope,
      inventory,
      groups,
      refused,
      alreadyLinked,
      counts: {
        requested: 58,
        planned: groups.reduce((n, g) => n + g.tasks.length, 0),
        refused: refused.length,
        alreadyLinked: alreadyLinked.length,
      },
    });
    return { ...body, reportDigest: digest(body) };
  });
}

/** Atomic, report-bound apply; not invoked by a default CLI invocation. */
export async function applyReviewedVendorLinks(
  raw: unknown,
  reviewedDigest: string,
  applyReviewedVendorLink = false,
) {
  if (!applyReviewedVendorLink)
    throw new HttpError(403, "Explicit --apply-reviewed-vendor-link required.");
  const report = vendorReportSchema.parse(raw);
  const { reportDigest, ...body } = report;
  if (
    reportDigest !== reviewedDigest ||
    digest(body) !== reviewedDigest ||
    report.refused.length ||
    report.counts.planned !== 58 ||
    report.alreadyLinked.length
  )
    throw new HttpError(
      409,
      "Review a complete unchanged 58-task report before apply.",
    );
  const plans = report.groups
    .flatMap((g) => g.tasks)
    .sort((a, b) => a.taskId.localeCompare(b.taskId));
  if (
    plans.length !== 58 ||
    new Set(plans.map((p) => p.taskId)).size !== 58 ||
    plans.some(
      (p) =>
        !report.inventory.tasks.some(
          (t) => t.id === p.taskId && t.version === p.recordVersion,
        ),
    )
  )
    throw new HttpError(
      409,
      "Report task set differs from reviewed inventory.",
    );
  return transaction(async (db) => {
    const { scope } = report;
    await membership(scope.workspaceId, scope.actorId, true, true, db);
    if (
      (
        await db.query(
          "SELECT scope_ids FROM members WHERE workspace_id=$1 AND user_id=$2",
          [scope.workspaceId, scope.actorId],
        )
      ).rows[0].scope_ids !== null
    )
      throw new HttpError(
        403,
        "Batch linking requires existing whole-workspace owner access.",
      );
    const project = (
      await db.query(
        "SELECT kind,data,archived_at FROM records WHERE id=$1 AND workspace_id=$2 FOR UPDATE",
        [mercadoProjectId, scope.workspaceId],
      )
    ).rows[0];
    if (
      !project ||
      project.kind !== "projects" ||
      project.archived_at ||
      project.data.name !== "Mercado"
    )
      throw new HttpError(409, "Mercado project changed.");
    const records = (
      await db.query<Snapshot>(
        "SELECT * FROM records WHERE workspace_id=$1 AND id=ANY($2::uuid[]) ORDER BY id FOR UPDATE",
        [
          scope.workspaceId,
          [
            ...plans.map((p) => p.taskId),
            ...new Set(plans.map((p) => p.organizationId)),
          ],
        ],
      )
    ).rows;
    let linked = 0,
      alreadyLinked = 0;
    for (const p of plans) {
      const task = records.find((r) => r.id === p.taskId),
        org = records.find((r) => r.id === p.organizationId);
      if (
        !task ||
        !org ||
        fingerprint(org) !== p.organizationDigest ||
        org.archived_at ||
        task.archived_at ||
        task.kind !== "tasks" ||
        task.data.ownerId !== scope.ownerId ||
        task.data.organizationId !== org.id
      )
        throw new HttpError(
          409,
          "Task, owner or linked organization changed after review.",
        );
      if (task.data.vendorResearch) {
        // A lost reply can only reconcile the exact once-saved state; never save again.
        const original = {
          ...task,
          version: p.recordVersion,
          data: { ...task.data, projectId: "", category: "Vendor" },
        };
        delete original.data.vendorResearch;
        if (
          task.version !== p.recordVersion + 1 ||
          fingerprint(original) !== p.taskDigest ||
          digest(task.data.vendorResearch) !==
            digest(p.changes.vendorResearch) ||
          task.data.projectId !== mercadoProjectId ||
          task.data.category !== "AI review"
        )
          throw new HttpError(
            409,
            "Already linked or subsequently changed; reconciliation held without replay.",
          );
        alreadyLinked++;
        continue;
      }
      if (
        fingerprint(task) !== p.taskDigest ||
        digest(deriveVendorResearch(task, org)) !==
          digest(p.changes.vendorResearch)
      )
        throw new HttpError(
          409,
          "Task changed after review; no changes applied.",
        );
      await saveRecordInTransaction(
        db,
        scope.actorId,
        scope.workspaceId,
        {
          id: task.id,
          kind: "tasks",
          version: p.recordVersion,
          data: { ...task.data, ...p.changes },
        },
        { reviewedVendorLink: true },
      );
      linked++;
    }
    return { linked, alreadyLinked, reportDigest };
  });
}
