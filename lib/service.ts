import { supplierSignature, trustedSupplierData, withoutSupplierMetadata } from "./supplier-research";
import { getAddress } from "ethers";
import {workDataFields,workStatuses} from "./work-item-model";
import {
  accessIds,
  checkRecordAccess,
  redactRecord,
  scopeSchema,
  validateScope,
  validateVisibility,
} from "./access";
import { normalizeType, typeKey, defaultType } from "./opportunity-types";
import { createHmac, randomUUID } from "node:crypto";
import { z } from "zod";
import type { PoolClient } from "pg";
import { pool, transaction } from "./db";
import { hash, token } from "./auth";
import {
  HttpError,
  kinds,
  recordSchema,
  type Kind,
  type RecordData,
} from "./model";
export async function lockActiveAccount(
  db: Pick<PoolClient, "query">,
  userId: string,
) {
  const account = (
    await db.query("SELECT merged_into FROM users WHERE id=$1 FOR SHARE", [
      userId,
    ])
  ).rows[0];
  if (!account || account.merged_into)
    throw new HttpError(
      401,
      "Your account changed. Sign in again to continue.",
    );
}
export async function membership(
  workspaceId: string,
  userId: string,
  write = false,
  owner = false,
  db: Pick<PoolClient, "query"> = pool(),
) {
  z.uuid().parse(workspaceId);
  await lockActiveAccount(db, userId);
  await db.query(
    `SELECT id FROM workspaces WHERE id=$1 FOR ${write ? "UPDATE" : "SHARE"}`,
    [workspaceId],
  );
  const member = (
    await db.query(
      "SELECT role FROM members WHERE workspace_id=$1 AND user_id=$2",
      [workspaceId, userId],
    )
  ).rows[0];
  if (!member) throw new HttpError(404, "Workspace not found.");
  if ((write && member.role === "viewer") || (owner && member.role !== "owner"))
    throw new HttpError(403, "Your workspace role does not allow this action.");
  return member.role as string;
}
async function audit(
  db: PoolClient,
  w: string,
  u: string,
  action: string,
  id: string | null,
  detail: unknown,
) {
  const result = await db.query(
    "INSERT INTO audit(workspace_id,actor_id,action,record_id,detail) VALUES($1,$2,$3,$4,$5) RETURNING id,action,record_id,detail,created_at,(SELECT name FROM users WHERE id=$2) AS actor",
    [w, u, action, id, JSON.stringify(detail)],
  );
  return result.rows[0];
}
async function validateReferences(db: PoolClient, w: string, data: RecordData) {
  for (const [field, kind] of Object.entries({
    organizationId: "organizations",
    personId: "people",
    projectId: "projects",
    opportunityId: "opportunities",
  })) {
    const id = data[field as keyof RecordData];
    if (
      id &&
      !(
        await db.query(
          "SELECT id FROM records WHERE id=$1 AND workspace_id=$2 AND kind=$3 FOR KEY SHARE",
          [id, w, kind],
        )
      ).rowCount
    )
      throw new HttpError(
        400,
        `The linked ${kind} record is not in this workspace.`,
      );
  }
  if (
    data.ownerId &&
    !(
      await db.query(
        "SELECT user_id FROM members WHERE workspace_id=$1 AND user_id=$2",
        [w, data.ownerId],
      )
    ).rowCount
  )
    throw new HttpError(400, "The owner must be a workspace member.");
}
export async function saveRecord(userId: string, w: string, input: unknown) {
  return transaction((db) => saveRecordInTransaction(db, userId, w, input));
}
export async function saveRecordInTransaction(
  db: PoolClient,
  userId: string,
  w: string,
  input: unknown,
  // Internal reviewed batch path only; never read this from API/MCP input.
  context?: { reviewedVendorLink: true },
) {
  const body = z
    .object({
      operationId: z.uuid().optional(),
      id: z.uuid().optional(),
      kind: z.enum(kinds),
      version: z.number().int().positive().optional(),
      data: recordSchema,
      visibilityIds: scopeSchema.optional(),
      privateNote: z
        .object({
          content: z.string().max(20000),
          version: z.number().int().min(0),
        })
        .optional(),
    })
    .parse(input && typeof input === "object" ? {...input,data:withoutSupplierMetadata((input as any).data)} : input);
  const fingerprint = body.operationId
    ? createHmac("sha256", process.env.AUTH_SECRET!)
        .update(JSON.stringify(body))
        .digest("hex")
    : null;
  {
    const role = await membership(w, userId, true, false, db);
    if (
      (body.visibilityIds !== undefined || body.privateNote !== undefined) &&
      role !== "owner"
    )
      throw new HttpError(
        403,
        "Only workspace owners can manage sharing or personal owner notes.",
      );
    if (body.visibilityIds !== undefined)
      await validateVisibility(db, w, body.visibilityIds);
    // Workspace lock makes reference checks, deletion, and import deduplication atomic.
    await db.query("SELECT id FROM workspaces WHERE id=$1 FOR UPDATE", [w]);
    if (body.operationId) {
      const receipt = (
        await db.query(
          "SELECT payload_hash,record_id,record_version FROM record_save_receipts WHERE user_id=$1 AND workspace_id=$2 AND operation_id=$3",
          [userId, w, body.operationId],
        )
      ).rows[0];
      if (receipt) {
        if (receipt.payload_hash !== fingerprint)
          throw new HttpError(
            409,
            "The previous save succeeded with different fields. Refresh and reopen the saved record before making further changes.",
          );
        await checkRecordAccess(db, userId, w, receipt.record_id);
        const saved = (
          await db.query(
            "SELECT * FROM records WHERE id=$1 AND workspace_id=$2",
            [receipt.record_id, w],
          )
        ).rows[0];
        if (!saved || saved.version !== receipt.record_version)
          throw new HttpError(
            409,
            "The previous save succeeded, but the record has since changed or been removed. Refresh before continuing.",
          );
        const activity =
          role === "owner"
            ? (
                await db.query(
                  "SELECT a.id,a.action,a.record_id,a.detail,a.created_at,u.name AS actor FROM audit a JOIN users u ON u.id=a.actor_id WHERE a.workspace_id=$1 AND a.record_id=$2 ORDER BY a.id DESC LIMIT 1",
                  [w, saved.id],
                )
              ).rows[0]
            : undefined;
        return {
          ...redactRecord(saved, await accessIds(db, userId, w)),
          ...(activity ? { activity } : {}),
        };
      }
    }
    if (
      body.id &&
      (
        await db.query(
          "SELECT archived_at FROM records WHERE id=$1 AND workspace_id=$2",
          [body.id, w],
        )
      ).rows[0]?.archived_at
    )
      throw new HttpError(409, "Restore this archived record before editing.");
    await checkRecordAccess(db, userId, w, body.id, body.data);
    await validateReferences(db, w, body.data);
    if (
      body.kind === "opportunities" &&
      !["Won", "Lost"].includes(body.data.stage) &&
      (!body.data.ownerId || !body.data.nextAction || !body.data.dueDate)
    )
      throw new HttpError(
        400,
        "Active opportunities need an owner, a next action, and a due date.",
      );
    if (body.kind === "opportunities") {
      body.data.category =
        defaultType(body.data.category) || normalizeType(body.data.category);
    }
    const id = body.id || randomUUID();
    const previous = body.id
      ? (
          await db.query(
            "SELECT data FROM records WHERE id=$1 AND workspace_id=$2",
            [id, w],
          )
        ).rows[0]?.data
      : undefined;
    const submitted = (input as any)?.data || {};
    if (context?.reviewedVendorLink) {
      if (role !== "owner" || body.kind !== "tasks" || !previous || previous.vendorResearch ||
          previous.category !== "Vendor" || previous.status !== "Open" || previous.projectId ||
          previous.source !== "AI research" || body.data.category !== "AI review" ||
          body.data.projectId !== "849ce3b6-614f-4512-b18c-2ec1871eaec0" || !body.data.vendorResearch)
        throw new HttpError(409, "Only an unlinked Open Vendor task may receive the reviewed vendor link.");
      const before = recordSchema.parse(previous);
      for (const key of Object.keys(before) as (keyof RecordData)[])
        if (!["projectId", "category", "vendorResearch"].includes(key) && JSON.stringify(before[key]) !== JSON.stringify(body.data[key]))
          throw new HttpError(409, "Vendor linking must preserve existing task fields.");
    } else {
      if (submitted.vendorResearch !== undefined && supplierSignature(submitted.vendorResearch) !== supplierSignature(previous?.vendorResearch ?? null))
        throw new HttpError(403, "Vendor research scope requires the reviewed batch linker.");
      if (previous?.vendorResearch) {
        for (const key of ["projectId", "organizationId", "ownerId", "category", "name", "description", "website"] as const)
          if (body.data[key] !== previous[key]) throw new HttpError(409, "Reviewed vendor research scope is immutable.");
        body.data.vendorResearch = previous.vendorResearch;
      }
    }
    if (previous?.workId || Object.keys(workDataFields).some(k => submitted[k] !== undefined) || (workStatuses as readonly string[]).includes(body.data.status))
      throw new HttpError(409, "Use the governed work-item operation; legacy saves cannot alter work items.");
    if (submitted.publicContacts !== undefined && supplierSignature(submitted.publicContacts) !== supplierSignature(previous?.publicContacts ?? []))
      throw new HttpError(403, "Public contact evidence requires the owner review import.");
    if (previous?.publicContacts) body.data.publicContacts = previous.publicContacts;
    if (submitted.organizationStanding !== undefined && supplierSignature(submitted.organizationStanding) !== supplierSignature(previous?.organizationStanding ?? null))
      throw new HttpError(403, "Organization standing requires the owner review import.");
    // Older clients may omit the field; ordinary edits must preserve the review.
    if (previous?.organizationStanding) body.data.organizationStanding = previous.organizationStanding;
    for (const key of ["supplierResearch", "supplierPreparation", "sourceTaskIds"]) {
      if (submitted[key] !== undefined && JSON.stringify(submitted[key]) !== JSON.stringify(previous?.[key]))
        throw new HttpError(403, "Supplier research sources and parent links require owner preparation.");
    }
    if (previous?.supplierPreparation || previous?.supplierResearch) {
      if (!trustedSupplierData(previous)) throw new HttpError(409, "Invalid supplier research approval.");
      for (const key of ["projectId", "organizationId", "ownerId", "category", "name", "description"])
        if ((body.data as any)[key] !== previous[key]) throw new HttpError(409, "Prepared supplier research scope is immutable. Keep the approved task unchanged.");
      Object.assign(body.data, { supplierResearch: previous.supplierResearch, supplierPreparation: previous.supplierPreparation, sourceTaskIds: previous.sourceTaskIds });
    }
    let record;
    if (body.id) {
      if (!body.version)
        throw new HttpError(400, "A record version is required.");
      record = (
        await db.query(
          "UPDATE records SET visibility_ids=CASE WHEN $6::boolean THEN $7::uuid[] ELSE visibility_ids END,stage_changed_at=CASE WHEN data->>'stage' IS DISTINCT FROM $1::jsonb->>'stage' THEN now() ELSE stage_changed_at END,data=$1,version=version+1,updated_at=now() WHERE id=$2 AND workspace_id=$3 AND kind=$4 AND version=$5 RETURNING *",
          [
            body.data,
            id,
            w,
            body.kind,
            body.version,
            body.visibilityIds !== undefined,
            body.visibilityIds ?? null,
          ],
        )
      ).rows[0];
      if (!record)
        throw new HttpError(
          409,
          "This record changed or was removed. Close this panel and refresh before editing again.",
        );
    } else {
      record = (
        await db.query(
          "INSERT INTO records(id,workspace_id,kind,data,visibility_ids) VALUES($1,$2,$3,$4,$5) RETURNING *",
          [id, w, body.kind, body.data, body.visibilityIds ?? null],
        )
      ).rows[0];
    }
    if (body.privateNote) {
      const note = (
        await db.query(
          "SELECT version FROM record_private_notes WHERE record_id=$1 AND author_id=$2 FOR UPDATE",
          [id, userId],
        )
      ).rows[0];
      if ((note?.version || 0) !== body.privateNote.version)
        throw new HttpError(
          409,
          "Your private note changed in another session. Reopen the record before saving.",
        );
      await db.query(
        "INSERT INTO record_private_notes(record_id,author_id,content) VALUES($1,$2,$3) ON CONFLICT(record_id,author_id) DO UPDATE SET content=EXCLUDED.content,version=record_private_notes.version+1,updated_at=now()",
        [id, userId, body.privateNote.content],
      );
    }
    const activity = await audit(
      db,
      w,
      userId,
      body.id ? "Record updated" : "Record created",
      id,
      {
        kind: body.kind,
        name: body.data.name,
        version: record.version,
        changes: previous
          ? Object.fromEntries(
              ["stage", "status", "dueDate", "nextAction", "ownerId"]
                .filter((k) => previous[k] !== body.data[k as keyof RecordData])
                .map((k) => [
                  k,
                  { from: previous[k], to: body.data[k as keyof RecordData] },
                ]),
            )
          : {},
        relatedIds: [
          ...new Set([
            ...(await contextIds(db, w, body.data)),
            ...(await contextIds(db, w, previous)),
          ]),
        ],
      },
    );
    if (
      body.kind === "opportunities" &&
      body.data.category &&
      !defaultType(body.data.category)
    ) {
      await db.query(
        "INSERT INTO user_opportunity_types(user_id,key,label) VALUES($1,$2,$3) ON CONFLICT(user_id,key) DO NOTHING",
        [userId, typeKey(body.data.category), body.data.category],
      );
    }
    if (body.operationId)
      await db.query(
        "INSERT INTO record_save_receipts(user_id,workspace_id,operation_id,payload_hash,record_id,record_version) VALUES($1,$2,$3,$4,$5,$6)",
        [userId, w, body.operationId, fingerprint, id, record.version],
      );
    return {
      ...redactRecord(record, await accessIds(db, userId, w)),
      ...(role === "owner" ? { activity } : {}),
    };
  }
}
export async function deleteRecord(
  userId: string,
  w: string,
  id: string,
  version: number,
) {
  z.uuid().parse(id);
  return transaction(async (db) => {
    const role = await membership(w, userId, true, false, db);
    await db.query("SELECT id FROM workspaces WHERE id=$1 FOR UPDATE", [w]);
    await checkRecordAccess(db, userId, w, id);
    if ((await db.query("SELECT data->>'workId' AS work_id FROM records WHERE id=$1 AND workspace_id=$2",[id,w])).rows[0]?.work_id)
      throw new HttpError(409,"Work items are retained; use the governed cancelled transition.");
    const linked = await db.query(
      `SELECT id FROM records WHERE workspace_id=$1 AND id<>$2 AND (data->>'organizationId'=$2::text OR data->>'personId'=$2::text OR data->>'projectId'=$2::text OR data->>'opportunityId'=$2::text) LIMIT 1`,
      [w, id],
    );
    if (linked.rowCount)
      throw new HttpError(
        409,
        "Other records link here. Remove those links before deleting.",
      );
    const { rows } = await db.query(
      "DELETE FROM records WHERE workspace_id=$1 AND id=$2 AND version=$3 RETURNING *",
      [w, id, version],
    );
    if (!rows[0])
      throw new HttpError(
        409,
        "This record changed or was removed. Refresh and try again.",
      );
    const activity = await audit(db, w, userId, "Record deleted", id, {
      kind: rows[0].kind,
      name: rows[0].data.name,
      relatedIds: await contextIds(db, w, rows[0].data),
    });
    return { ok: true, ...(role === "owner" ? { activity } : {}) };
  });
}
export async function importRecords(userId: string, w: string, input: unknown) {
  const body = z
    .object({
      kind: z.enum(["people", "organizations"]),
      rows: z.array(recordSchema).min(1).max(500),
    })
    .parse(input);
  if(body.rows.some(r => r.workId || Object.keys(workDataFields).some(k => (r as any)[k] !== undefined)))
    throw new HttpError(409,"Work-item fields require the governed source operation.");
  if (body.rows.some((r) => r.publicContacts !== undefined))
    throw new HttpError(403, "Public contact evidence requires the owner review import.");
  if (body.rows.some((r) => r.organizationStanding !== undefined))
    throw new HttpError(403, "Organization standing requires the owner review import.");
  if (body.rows.some(r => r.vendorResearch !== undefined))
    throw new HttpError(403, "Vendor research scope requires the reviewed batch linker.");
  return transaction(async (db) => {
    await membership(w, userId, true, false, db);
    await db.query("SELECT id FROM workspaces WHERE id=$1 FOR UPDATE", [w]);
    const importIds = await accessIds(db, userId, w);
    if (
      (
        await db.query(
          "SELECT scope_ids FROM members WHERE user_id=$1 AND workspace_id=$2",
          [userId, w],
        )
      ).rows[0].scope_ids !== null
    )
      throw new HttpError(
        403,
        "CSV import requires whole-workspace access. Add linked records individually.",
      );
    let imported = 0,
      skipped = 0;
    for (const data of body.rows) {
      await checkRecordAccess(db, userId, w, undefined, data);
      await validateReferences(db, w, data);
      const duplicate = (
        await db.query(
          `SELECT id FROM records WHERE workspace_id=$1 AND kind=$2 AND ($5::uuid[] IS NULL OR id=ANY($5)) AND (($4<>'' AND lower(data->>'email')=lower($4)) OR ($2='organizations' AND $6<>'' AND regexp_replace(substring(lower(data->>'website') from '^https?://([^/:?#]+)'), '^www\\.', '')=$6) OR ($4='' AND $6='' AND COALESCE(data->>'email','')='' AND COALESCE(data->>'website','')='' AND lower(data->>'name')=lower($3))) LIMIT 1`,
          [
            w,
            body.kind,
            data.name,
            data.email,
            importIds,
            data.website
              ? new URL(data.website).hostname
                  .toLowerCase()
                  .replace(/^www\./, "")
              : "",
          ],
        )
      ).rowCount;
      if (duplicate) {
        skipped++;
        continue;
      }
      const importedId = randomUUID();
      await db.query(
        "INSERT INTO records(id,workspace_id,kind,data) VALUES($1,$2,$3,$4)",
        [importedId, w, body.kind, data],
      );
      importIds?.push(importedId);
      imported++;
    }
    await audit(db, w, userId, "CSV imported", null, {
      kind: body.kind,
      imported,
      skipped,
    });
    return { imported, skipped };
  });
}
// A tiny authenticated change check avoids repeatedly transferring workspace records.
export async function workspaceRevision(userId: string, w: string) {
  return transaction(async (db) => {
    await membership(w, userId, false, false, db);
    const result = await db.query(
      "SELECT read_revision::text AS revision FROM workspaces WHERE id=$1", [w],
    );
    return { revision: result.rows[0].revision };
  });
}
export async function snapshot(
  userId: string,
  w: string,
  paging?: { cursor?: string; limit?: number },
) {
  return transaction(async (db) => {
    const role = await membership(w, userId, false, false, db);
    const ids = await accessIds(db, userId, w);
    const revision = (
      await db.query(
        "SELECT read_revision::text AS revision FROM workspaces WHERE id=$1",
        [w],
      )
    ).rows[0].revision;
    const limit = paging
      ? z
          .number()
          .int()
          .min(1)
          .max(200)
          .parse(paging.limit ?? 100)
      : null;
    let after: string | null = null;
    if (paging?.cursor) {
      let cursor;
      try {
        cursor = JSON.parse(Buffer.from(paging.cursor, "base64url").toString());
      } catch {
        throw new HttpError(400, "Invalid page cursor.");
      }
      const parsed = z
        .object({
          id: z.uuid(),
          revision: z.string(),
          workspace: z.uuid(),
          user: z.uuid(),
        })
        .safeParse(cursor);
      if (
        !parsed.success ||
        parsed.data.workspace !== w ||
        parsed.data.user !== userId
      )
        throw new HttpError(400, "Invalid page cursor.");
      if (parsed.data.revision !== revision)
        throw new HttpError(
          409,
          "Workspace changed while loading. Please refresh.",
        );
      after = parsed.data.id;
    }
    const records = await db.query(
      paging
        ? "SELECT * FROM records WHERE workspace_id=$1 AND ($2::uuid[] IS NULL OR id=ANY($2)) AND ($3::uuid IS NULL OR id>$3) ORDER BY id LIMIT $4"
        : "SELECT * FROM records WHERE workspace_id=$1 AND ($2::uuid[] IS NULL OR id=ANY($2)) ORDER BY updated_at DESC,id",
      paging ? [w, ids, after, limit! + 1] : [w, ids],
    );
    const hasMore = limit !== null && records.rows.length > limit;
    const pageRows =
      limit === null ? records.rows : records.rows.slice(0, limit);
    const nextCursor = hasMore
      ? Buffer.from(
          JSON.stringify({
            id: pageRows.at(-1).id,
            revision,
            workspace: w,
            user: userId,
          }),
        ).toString("base64url")
      : null;
    if (after)
      return {
        records: pageRows.map((r) => redactRecord(r, ids)),
        nextCursor,
        revision,
        role,
        limited: false,
        members: [],
        audit: [],
      };
    const members = await db.query(
      "SELECT u.id,u.name,m.role,m.scope_ids FROM members m JOIN users u ON u.id=m.user_id WHERE workspace_id=$1 ORDER BY u.name",
      [w],
    );
    const audits =
      ids === null
        ? await db.query(
            "SELECT a.id,a.action,a.record_id,a.detail,a.created_at,u.name AS actor FROM audit a JOIN users u ON u.id=a.actor_id WHERE workspace_id=$1 ORDER BY a.id DESC LIMIT 100",
            [w],
          )
        : { rows: [] };
    return {
      role,
      revision,
      limited: members.rows.find((m) => m.id === userId)?.scope_ids !== null,
      records: pageRows.map((r) => redactRecord(r, ids)),
      ...(paging ? { nextCursor } : {}),
      members: members.rows.map((m) =>
        role === "owner" ? m : { id: m.id, name: m.name, role: m.role },
      ),
      audit: audits.rows,
    };
  });
}
export async function createInvite(userId: string, w: string, input: unknown) {
  const body = z
    .object({
      email: z.email().max(254).optional(),
      wallet: z
        .string()
        .trim()
        .regex(
          /^0x[a-fA-F0-9]{40}$/,
          "Enter a 42-character Ethereum address starting with 0x.",
        )
        .refine((v) => {
          try {
            getAddress(v);
            return !/^0x0{40}$/i.test(v);
          } catch {
            return false;
          }
        }, "Enter a valid Ethereum address (0x…), with a valid checksum when mixed case.")
        .transform((v) => getAddress(v).toLowerCase())
        .optional(),
      role: z.enum(["editor", "viewer"]),
      scopeIds: scopeSchema.default(null),
    })
    .refine(
      (v) => !!v.email !== !!v.wallet,
      "Choose either an email or a wallet address.",
    )
    .parse(input);
  const raw = token();
  await transaction(async (db) => {
    await membership(w, userId, true, true, db);
    await db.query("SELECT id FROM workspaces WHERE id=$1 FOR UPDATE", [w]);
    await validateScope(db, w, body.scopeIds);
    await db.query(
      "UPDATE invites SET revoked_at=now() WHERE workspace_id=$1 AND (email=$2 OR wallet=$3) AND accepted_at IS NULL AND revoked_at IS NULL",
      [w, body.email?.toLowerCase() || null, body.wallet || null],
    );
    await db.query(
      "INSERT INTO invites(hash,workspace_id,email,role,expires_at,scope_ids,wallet) VALUES($1,$2,$3,$4,now()+interval '7 days',$5,$6)",
      [
        hash(raw),
        w,
        body.email?.toLowerCase() || null,
        body.role,
        body.scopeIds,
        body.wallet || null,
      ],
    );
    await audit(db, w, userId, "Invitation created", null, {
      role: body.role,
      email: body.email,
      wallet: body.wallet,
    });
  });
  return { token: raw };
}
export async function acceptInvite(userId: string, raw: string) {
  return transaction(async (db) => {
    await lockActiveAccount(db, userId);
    const candidate = (
      await db.query("SELECT workspace_id FROM invites WHERE hash=$1", [
        hash(raw),
      ])
    ).rows[0];
    if (candidate)
      await db.query("SELECT id FROM workspaces WHERE id=$1 FOR UPDATE", [
        candidate.workspace_id,
      ]);
    const invite = (
      await db.query(
        "SELECT * FROM invites WHERE hash=$1 AND expires_at>now() AND accepted_at IS NULL AND revoked_at IS NULL FOR UPDATE",
        [hash(raw)],
      )
    ).rows[0];
    if (!invite)
      throw new HttpError(400, "This invitation is invalid or expired.");
    if (
      !(
        await db.query(
          "SELECT value FROM identities WHERE user_id=$1 AND kind=$3 AND value=$2",
          [
            userId,
            invite.wallet || invite.email,
            invite.wallet ? "ethereum" : "email",
          ],
        )
      ).rowCount
    )
      throw new HttpError(
        403,
        invite.wallet
          ? "Sign in with or link the invited Ethereum wallet, then open this invitation again."
          : "Verify the email address this invitation was sent to in Settings, then open the invitation again.",
      );
    await db.query(
      "INSERT INTO members(workspace_id,user_id,role,scope_ids) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING",
      [invite.workspace_id, userId, invite.role, invite.scope_ids],
    );
    await db.query("UPDATE invites SET accepted_at=now() WHERE hash=$1", [
      hash(raw),
    ]);
    await audit(
      db,
      invite.workspace_id,
      userId,
      "Invitation accepted",
      null,
      {},
    );
    return { workspaceId: invite.workspace_id };
  });
}
export async function updateMember(userId: string, w: string, input: unknown) {
  const body = z
    .object({
      userId: z.uuid(),
      role: z.enum(["editor", "viewer", "remove"]),
      scopeIds: scopeSchema.optional(),
    })
    .parse(input);
  return transaction(async (db) => {
    await membership(w, userId, true, true, db);

    const target = (
      await db.query(
        "SELECT role FROM members WHERE workspace_id=$1 AND user_id=$2 FOR UPDATE",
        [w, body.userId],
      )
    ).rows[0];
    if (!target || target.role === "owner")
      throw new HttpError(400, "The workspace owner cannot be changed here.");
    if (body.scopeIds !== undefined) await validateScope(db, w, body.scopeIds);
    if (body.role === "remove") {
      if (
        (
          await db.query(
            "SELECT id FROM records WHERE workspace_id=$1 AND data->>'ownerId'=$2 LIMIT 1",
            [w, body.userId],
          )
        ).rowCount
      )
        throw new HttpError(
          409,
          "Reassign this member’s records before removing them.",
        );
      await db.query(
        "UPDATE records SET visibility_ids=array_remove(visibility_ids,$2::uuid),version=version+1,updated_at=now() WHERE workspace_id=$1 AND $2::uuid=ANY(visibility_ids)",
        [w, body.userId],
      );
      await db.query(
        "DELETE FROM members WHERE workspace_id=$1 AND user_id=$2",
        [w, body.userId],
      );
    } else
      await db.query(
        "UPDATE members SET role=$1,scope_ids=CASE WHEN $4::boolean THEN $5::uuid[] ELSE scope_ids END WHERE workspace_id=$2 AND user_id=$3",
        [
          body.role,
          w,
          body.userId,
          body.scopeIds !== undefined,
          body.scopeIds ?? null,
        ],
      );
    await audit(db, w, userId, "Member access changed", null, body);
    return { ok: true };
  });
}

async function contextIds(
  db: PoolClient,
  w: string,
  data?: RecordData,
): Promise<string[]> {
  if (!data) return [];
  const seeds = [
    data.personId,
    data.organizationId,
    data.projectId,
    data.opportunityId,
  ].filter(Boolean);
  if (!seeds.length) return [];
  const rows = await db.query(
    `WITH RECURSIVE parents AS (
 SELECT id,data FROM records WHERE workspace_id=$1 AND id=ANY($2::uuid[])
 UNION SELECT r.id,r.data FROM records r JOIN parents p ON r.id::text IN (p.data->>'personId',p.data->>'organizationId',p.data->>'projectId',p.data->>'opportunityId') WHERE r.workspace_id=$1
 ) SELECT id FROM parents`,
    [w, seeds],
  );
  return rows.rows.map((r) => r.id);
}
export async function timeline(userId: string, w: string, id: string) {
  return transaction(async (db) => {
    await membership(w, userId, false, false, db);
    const ids = await accessIds(db, userId, w);
    await checkRecordAccess(db, userId, w, id);

    z.uuid().parse(id);
    if (
      !(
        await db.query(
          "SELECT id FROM records WHERE workspace_id=$1 AND id=$2",
          [w, id],
        )
      ).rowCount
    )
      throw new HttpError(404, "Record not found.");
    const rows = await db.query(
      `WITH RECURSIVE related AS (
 SELECT id FROM records WHERE workspace_id=$1 AND id=$2
 UNION SELECT r.id FROM records r JOIN related p ON p.id::text IN(r.data->>'personId',r.data->>'organizationId',r.data->>'projectId',r.data->>'opportunityId') WHERE r.workspace_id=$1 AND ($3::uuid[] IS NULL OR r.id=ANY($3))
 ) SELECT a.id,a.record_id,a.action,a.detail,a.created_at,u.name AS actor,
 CASE WHEN r.kind='notes' AND a.id=(SELECT max(b.id) FROM audit b WHERE b.workspace_id=$1 AND b.record_id=r.id) THEN r.data->>'description' ELSE NULL END AS note
 FROM audit a JOIN users u ON u.id=a.actor_id LEFT JOIN records r ON r.id=a.record_id AND r.workspace_id=$1
 WHERE a.workspace_id=$1 AND ($3::uuid[] IS NULL OR a.record_id=ANY($3)) AND (a.record_id IN(SELECT id FROM related) OR a.detail->'relatedIds' @> to_jsonb(ARRAY[$2::text]))
 ORDER BY a.created_at DESC,a.id DESC LIMIT 100`,
      [w, id, ids],
    );
    if (ids !== null) {
      const current = (
        await db.query(
          "SELECT id,kind,data FROM records WHERE id=ANY($1::uuid[]) AND workspace_id=$2",
          [ids, w],
        )
      ).rows;
      return {
        events: rows.rows.map((event) => {
          const record = current.find((r) => r.id === event.record_id);
          return {
            ...event,
            detail: { name: record?.data.name || "Record", kind: record?.kind },
          };
        }),
      };
    }
    return { events: rows.rows };
  });
}
export async function listInvites(userId: string, w: string) {
  await membership(w, userId, false, true);
  const rows = await pool().query(
    `SELECT id,email,wallet,role,scope_ids,created_at,expires_at,CASE WHEN revoked_at IS NOT NULL THEN 'Revoked' WHEN accepted_at IS NOT NULL THEN 'Accepted' WHEN expires_at<now() THEN 'Expired' ELSE 'Pending' END AS status FROM invites WHERE workspace_id=$1 ORDER BY created_at DESC LIMIT 100`,
    [w],
  );
  return { invites: rows.rows };
}
export async function revokeInvite(userId: string, w: string, id: string) {
  z.uuid().parse(id);
  return transaction(async (db) => {
    await membership(w, userId, true, true, db);
    const r = await db.query(
      "UPDATE invites SET revoked_at=now() WHERE id=$1 AND workspace_id=$2 AND revoked_at IS NULL AND accepted_at IS NULL RETURNING email,wallet",
      [id, w],
    );
    if (!r.rowCount)
      throw new HttpError(
        409,
        "This invitation has already been accepted or revoked.",
      );
    await audit(db, w, userId, "Invitation revoked", null, {
      email: r.rows[0].email,
      wallet: r.rows[0].wallet,
    });
    return { ok: true };
  });
}
export async function previewInvite(raw: string) {
  const row = (
    await pool().query(
      `SELECT w.name,i.email,i.wallet,i.role,i.scope_ids FROM invites i JOIN workspaces w ON w.id=i.workspace_id WHERE i.hash=$1 AND i.expires_at>now() AND i.accepted_at IS NULL AND i.revoked_at IS NULL`,
      [hash(raw)],
    )
  ).rows[0];
  if (!row)
    throw new HttpError(
      400,
      "This invitation is expired, revoked, or already accepted. Ask the workspace owner for a new link.",
    );
  return row;
}
