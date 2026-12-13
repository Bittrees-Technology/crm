import { intakeSourceWork, workSourceIntakeEnabled } from "../../../lib/work-source-intake";
import {workItemsEnabled,createWorkItem,readWorkItem,transitionWorkItem,approveWorkHuman,readWorkOutbox} from "../../../lib/work-items";
import { workflowAssignmentSource, workflowAssignmentSourceEnabled } from "@/lib/workflow-assignment-source";
import { reviewPeopleContacts } from "@/lib/contact-research";
import { backlogConsent } from "@/lib/backlog-consent";
import { reviewOrganizationStanding } from "@/lib/organization-standing";
import { supplierInventory, prepareSupplier } from "@/lib/supplier-preparation";
import { investorProfile } from "@/lib/investor-profile";
import { reviewTaskConsents, changeTaskConsent } from "@/lib/workflow-task-consent";
import { projectOptions, configureProject } from "@/lib/project-automation";
import * as datasets from "@/lib/datasets";
import { datasetMcp } from "@/lib/dataset-mcp";
import { datasetOperationLimit } from "@/lib/dataset-rate-limit";
import { cookie as sharedCookie } from "../../../shared/sso/client.mjs";
import * as leadDrafts from "@/lib/lead-drafts";
import { leadMcp } from "@/lib/lead-mcp-http";
import * as workflow from "@/lib/workflow";
import * as leads from "@/lib/leads";
import * as aiWrites from "@/lib/ai-writes";
import * as ai from "@/lib/ai";
import * as autonote from "@/lib/autonote";
import { privateNote, inspectAccess } from "@/lib/sharing";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import {
  checkOrigin,
  cookie,
  cookieName,
  authenticationCookieName,
  currentUser,
  hash,
  rateLimit,
  setCookie,
  startChallenge,
  verifyChallenge,
} from "@/lib/auth";
import { pool, transaction } from "@/lib/db";
import { HttpError } from "@/lib/model";
import {
  acceptInvite,
  createInvite,
  deleteRecord,
  importRecords,
  membership,
  lockActiveAccount,
  saveRecord,
  snapshot,
  workspaceRevision,
  updateMember,
  listInvites,
  revokeInvite,
  previewInvite,
  timeline,
} from "@/lib/service";
import {
  previewDigest,
  digestPreference,
  saveDigestPreference,
  runDigests,
} from "@/lib/digest";
import { workspaceOperation } from "@/lib/workspaces";
import { completeRecovery } from "@/lib/recovery";
import { timingSafeEqual } from "node:crypto";
export const maxDuration = 300;
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
async function handle(req: NextRequest) {
  const path = req.nextUrl.pathname.replace(/^\/api\//, "");
  const json = (
    data: unknown,
    status = 200,
    headers: Record<string, string> = {},
  ) =>
    NextResponse.json(data, {
      status,
      headers: { "Cache-Control": "no-store", ...headers },
    });
  try {
    if (path === "integrations/work-items/intake") {
      if (!workSourceIntakeEnabled()) throw new HttpError(404, "Not found.");
      if (req.method !== "POST") return json({error:"Method not allowed."},405,{Allow:"POST"});
      if (req.nextUrl.search || req.headers.has("cookie") || req.headers.has("origin"))
        throw new HttpError(403,"Use signed source transport without session headers.");
      if (!/^application\/json(?:;\s*charset=utf-8)?$/i.test(req.headers.get("content-type")||"") ||
          ![null,"identity"].includes(req.headers.get("content-encoding"))) throw new HttpError(415,"Use uncompressed JSON.");
      const reader=req.body?.getReader(); if(!reader) throw new HttpError(400,"Source body required.");
      const chunks:Uint8Array[]=[];let size=0;
      try { for(;;) { const next=await reader.read();if(next.done)break;size+=next.value.byteLength;
        if(size>256000)throw new HttpError(413,"Source body too large.");chunks.push(next.value); } }
      finally { await reader.cancel(); }
      let input:unknown;
      try { input=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(Buffer.concat(chunks))); }
      catch { throw new HttpError(400,"Invalid source JSON."); }
      return json(await intakeSourceWork(input));
    }
    if (path === "cron/digest" && req.method === "GET") {
      const expected = Buffer.from("Bearer " + (process.env.CRON_SECRET || "")),
        actual = Buffer.from(req.headers.get("authorization") || "");
      if (
        !process.env.CRON_SECRET ||
        actual.length !== expected.length ||
        !timingSafeEqual(actual, expected)
      )
        throw new HttpError(401, "Unauthorized.");
      const result = await runDigests();
      return json(result, result.failed || result.remaining ? 503 : 200);
    }
    if (path === "config" && req.method === "GET")
      return json({
        emailEnabled:
          !!(process.env.RESEND_API_KEY &&
            (process.env.SIGNIN_EMAIL_FROM || process.env.EMAIL_FROM)) ||
          (process.env.NODE_ENV !== "production" &&
            process.env.DEV_EMAIL_CONSOLE === "true"),
        developmentEmail:
          process.env.NODE_ENV !== "production" &&
          process.env.DEV_EMAIL_CONSOLE === "true",
      });
    if (path === "health" && req.method === "GET") {
      await pool().query("SELECT id FROM workspaces LIMIT 1");
      return json({ status: "ok", version: "0.5.1" });
    }
    if (
      path.startsWith("integrations/autonote/") &&
      ["exchange", "publish", "disconnect"].includes(path.split("/").at(-1)!) &&
      req.method === "POST"
    ) {
      const raw = await req.text();
      if (raw.length > 150000) throw new HttpError(413, "Request too large.");
      const input = JSON.parse(raw || "{}");
      const operation = path.split("/").at(-1);
      if (operation === "exchange") return json(await autonote.exchange(input));
      const bearer = req.headers
        .get("authorization")
        ?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];
      if (!bearer) throw new HttpError(401, "Connection token required.");
      await rateLimit("autonote:" + hash(bearer), 100);
      return json(
        operation === "publish"
          ? await autonote.publish(bearer, input)
          : await autonote.revokeBearer(bearer),
      );
    }

    if (
      [
        "integrations/ai/exchange",
        "integrations/ai/read",
        "integrations/ai/disconnect",
        "integrations/ai/writes/status",
        "integrations/ai/writes/prepare",
        "integrations/ai/writes/publish",
      ].includes(path) &&
      req.method === "POST"
    ) {
      if (!path.endsWith("/disconnect")) ai.requireAiEnabled();
      const raw = await req.text();
      if (raw.length > 20000) throw new HttpError(413, "Request too large.");
      const input = JSON.parse(raw || "{}");
      if (path.endsWith("/exchange")) return json(await ai.exchange(input));
      const bearer = req.headers
        .get("authorization")
        ?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];
      if (!bearer) throw new HttpError(401, "AI connection required.");
      await rateLimit("ai:" + hash(bearer), 100);
      if (path === "integrations/ai/writes/status") {
        z.strictObject({}).parse(input);
        return json(await aiWrites.writeStatus(bearer));
      }
      if (path === "integrations/ai/writes/prepare")
        return json(await aiWrites.prepare(bearer, input));
      if (path === "integrations/ai/writes/publish")
        return json(await aiWrites.publish(bearer, input));
      return json(
        path.endsWith("/disconnect")
          ? await ai.revokeBearer(bearer, input)
          : await ai.read(bearer, input),
      );
    }
    if (path === "integrations/leads/mcp" && req.method !== "POST") {
      const origin = req.headers.get("origin");
      if (origin) checkOrigin(req);
      return new Response(null, {
        status: 405,
        headers: { Allow: "POST", "Cache-Control": "no-store" },
      });
    }
    if (
      [
        "integrations/leads/mcp",
        "integrations/leads/brief",
        "integrations/leads/prepare",
        "integrations/leads/status",
        "integrations/leads/execute",
      ].includes(path) &&
      req.method === "POST"
    ) {
      const bearer = req.headers
        .get("authorization")
        ?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];
      if (!bearer) throw new HttpError(401, "Lead connection required.");
      await rateLimit("leads:" + hash(bearer), 40);
      const raw = await req.text();
      if (raw.length > 120000) throw new HttpError(413, "Preview too large.");
      const input = JSON.parse(raw || "{}");
      if (path.endsWith("/mcp")) {
        const result = await leadMcp(req, bearer, input);
        return result === null
          ? new Response(null, {
              status: 202,
              headers: { "Cache-Control": "no-store" },
            })
          : json(result);
      }
      if (path.endsWith("/brief")) {
        z.strictObject({}).parse(input);
        return json(await leads.agentBrief(bearer));
      }
      if (path.endsWith("/execute"))
        return json(await leads.executeQualifiedLeads(bearer, input));
      if (path.endsWith("/status"))
        return json(await leads.agentStatus(bearer, input));
      return json(await leads.prepare(bearer, input));
    }
    if (path === "integrations/workflow-assignments") {
      if (!workflowAssignmentSourceEnabled()) throw new HttpError(404, "Not found.");
      if (req.method !== "POST") return new Response(null, {status:405,headers:{Allow:"POST","Cache-Control":"no-store"}});
      if (req.nextUrl.search || req.headers.has("cookie") || req.headers.has("origin"))
        throw new HttpError(403,"Use the protected workflow source transport.");
      const bearer=req.headers.get("authorization")?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];
      if(!bearer)throw new HttpError(401,"Workflow source connection required.");
      if(!/^application\/json(?:;\s*charset=utf-8)?$/i.test(req.headers.get("content-type")||"") ||
        ![null,"identity"].includes(req.headers.get("content-encoding")))throw new HttpError(415,"Use uncompressed JSON.");
      const reader=req.body?.getReader();if(!reader)throw new HttpError(400,"Workflow source body required.");
      const chunks:Uint8Array[]=[];let size=0;
      try{for(;;){const next=await reader.read();if(next.done)break;size+=next.value.byteLength;
        if(size>24000)throw new HttpError(413,"Workflow source request too large.");chunks.push(next.value);}}
      finally{await reader.cancel();}
      let input:unknown;
      try{input=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(Buffer.concat(chunks)));}
      catch{throw new HttpError(400,"Invalid workflow source JSON.");}
      return json(await workflowAssignmentSource(bearer,input,Object.fromEntries(req.headers.entries())));
    }
    if (path === "integrations/datasets/mcp") {
      if (req.headers.get("origin")) checkOrigin(req);
      if (req.method !== "POST")
        return new Response(null, {
          status: 405,
          headers: { Allow: "POST", "Cache-Control": "no-store" },
        });
      const bearer = req.headers
        .get("authorization")
        ?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];
      if (!bearer) throw new HttpError(401, "Dataset connection required.");
      // Bound all inbound traffic before reading/parsing the body.
      await rateLimit("dataset:transport:" + hash(bearer), 240);
      const raw = await req.text();
      if (Buffer.byteLength(raw) > 2_000_000)
        throw new HttpError(413, "Dataset too large.");
      const input = JSON.parse(raw || "{}");
      await datasetOperationLimit(bearer, input);
      const result = await datasetMcp(
        bearer,
        input,
        req.headers.get("mcp-protocol-version"),
      );
      return result === null
        ? new Response(null, {
            status: 202,
            headers: { "Cache-Control": "no-store" },
          })
        : json(result);
    }
    let body: Record<string, unknown> = {};
    if (req.method !== "GET") {
      checkOrigin(req);
      if (Number(req.headers.get("content-length") || 0) > 1_000_000)
        throw new HttpError(
          413,
          "Upload is too large. Import up to 500 rows at a time.",
        );
      const raw = await req.text();
      if (raw.length > 1_000_000)
        throw new HttpError(413, "Upload is too large.");
      body = raw ? JSON.parse(raw) : {};
    }
    if (path.startsWith("auth/") && req.method === "POST") {
      const ip = process.env.VERCEL
        ? req.headers.get("x-vercel-forwarded-for") || "unknown"
        : "local";
      await rateLimit("auth-ip:" + ip, 40);
      if (path === "auth/challenge") {
        const result = await startChallenge(
          req,
          z
            .object({
              kind: z.enum(["email", "ethereum"]),
              value: z.string().max(254),
              link: z.boolean().optional(),
              recoveryToken: z
                .string()
                .regex(/^[a-f0-9]{64}$/)
                .optional(),
              chainId: z
                .number()
                .int()
                .positive()
                .max(Number.MAX_SAFE_INTEGER)
                .optional(),
            })
            .parse(body),
        );
        const response=json(result.body,200,{"Set-Cookie":result.cookie});
        if('authenticationCookie' in result&&typeof result.authenticationCookie==='string')response.headers.append('Set-Cookie',result.authenticationCookie);
        return response;
      }
      if (path === "auth/verify") {
        const result = await verifyChallenge(
          req,
          z
            .object({
              id: z.uuid(),
              proof: z.string().max(2048),
              recover: z.boolean().optional(),
            })
            .parse(body),
        );
        const response=json(result.body,200,{"Set-Cookie":result.cookie});
        if('authenticationCookie' in result&&typeof result.authenticationCookie==='string')response.headers.append('Set-Cookie',result.authenticationCookie);
        return response;
      }
      if (path === "auth/recover") {
        const input = z
          .object({
            token: z.string().regex(/^[a-f0-9]{64}$/),
            confirm: z.literal(true),
          })
          .parse(body);
        const result = await completeRecovery(req, input.token);
        const response=json(result.body,200,{"Set-Cookie":result.cookie});
        if('authenticationCookie' in result&&typeof result.authenticationCookie==='string')response.headers.append('Set-Cookie',result.authenticationCookie);
        return response;
      }
      if (path === "auth/logout") {
        await pool().query("DELETE FROM sessions WHERE hash=$1", [
          hash(cookie(req, cookieName)),
        ]);
        const response = json({ ok: true }, 200, {
          "Set-Cookie": setCookie(cookieName, "", 0),
        });
        const sharedOrigin = process.env.APP_URL || new URL(req.url).origin;
        response.headers.append(
          "Set-Cookie",
          sharedCookie("bt-sso-skip", "1", 604800, sharedOrigin),
        );
        response.headers.append(
          "Set-Cookie",
          sharedCookie("bt-sso-published", "", 0, sharedOrigin),
        );
        return response;
      }
    }
    const workRoute=path.match(/^workspaces\/([^/]+)\/work-items(?:\/([^/]+))?(?:\/(human-approval))?$/);
    if(workRoute){
      if(!workItemsEnabled())throw new HttpError(404,"Not found.");
      const [,workspace,workId,human]=workRoute;z.uuid().parse(workspace);
      const actor=(await currentUser(req))!;
      if(req.method!=="GET")await rateLimit("user:"+actor.id,300);
      if(!workId&&req.method==="POST")return json(await createWorkItem(actor.id,workspace,body),201);
      if(workId==="outbox"&&!human&&req.method==="GET")return json(await readWorkOutbox(actor.id,workspace,req.nextUrl.searchParams.get("after")??"0",Number(req.nextUrl.searchParams.get("limit")??100)));
      if(workId){z.uuid().parse(workId);
        if(human&&req.method==="POST")return json(await approveWorkHuman(req,workspace,workId,body),201);
        if(!human&&req.method==="GET")return json(await readWorkItem(actor.id,workspace,workId));
        if(!human&&req.method==="PATCH")return json(await transitionWorkItem(actor.id,workspace,workId,body));
      }
      throw new HttpError(404,"Not found.");
    }
    const user = (await currentUser(req))!;
    if (req.method !== "GET") await rateLimit("user:" + user.id, 300);

    if (path === "me/views" && req.method === "GET")
      return json(
        await workflow.views(
          user.id,
          req.nextUrl.searchParams.get("workspace") || "",
        ),
      );
    if (path === "me/views" && req.method === "POST")
      return json(
        await workflow.views(
          user.id,
          z.uuid().parse(body.workspaceId),
          body.view,
          body.renameFrom,
        ),
      );
    if (path === "me/views" && req.method === "DELETE")
      return json(
        await workflow.deleteView(
          user.id,
          z.uuid().parse(body.workspaceId),
          String(body.name),
        ),
      );
    if (path === "records/archive" && req.method === "POST")
      return json(
        await workflow.archive(
          user.id,
          z.uuid().parse(body.workspaceId),
          body.record,
        ),
      );
    if (path === "datasets/projects/preview" && req.method === "POST")
      return json(await datasets.datasetProjectPreview(user.id, body));
    if (path === "datasets/projects/approve" && req.method === "POST")
      return json(await datasets.datasetProjectApprove(user.id, body));
    if (path === "datasets/updates" && req.method === "GET")
      return json(
        await datasets.datasetUpdates(
          user.id,
          req.nextUrl.searchParams.get("id") || "",
        ),
      );
    if (path === "datasets/apply" && req.method === "POST")
      return json(await datasets.datasetApply(user.id, body));
    if (path === "datasets/export" && req.method === "GET") {
      const training = req.nextUrl.searchParams.get("training") === "true";
      const data = await datasets.datasetRead(
        user.id,
        req.nextUrl.searchParams.get("id") || "",
        training,
      );
      return new Response(
        training
          ? (data as unknown[]).map((r) => JSON.stringify(r)).join("\n")
          : JSON.stringify(data, null, 2),
        {
          headers: {
            "Content-Type": training
              ? "application/x-ndjson"
              : "application/json",
            "Content-Disposition": `attachment; filename="dataset.${training ? "jsonl" : "json"}"`,
            "Cache-Control": "no-store",
          },
        },
      );
    }
    if (path === "datasets/choices" && req.method === "GET")
      return json(
        await datasets.datasetChoices(
          user.id,
          req.nextUrl.searchParams.get("workspace") || "",
        ),
      );
    if (path === "datasets/workflow-task-consents" && req.method === "GET")
      return json(await reviewTaskConsents(user.id, req.nextUrl.searchParams.get("id")));
    if (path === "datasets/workflow-task-consents" && req.method === "POST")
      return json(await changeTaskConsent(user.id, body));
    if (path === "datasets/backlog/consent" && req.method === "POST")
      return json(await backlogConsent(user.id, body));
    if (path === "datasets/projects/permissions" && req.method === "GET")
      return json(
        await projectOptions(
          user.id,
          new URL(req.url).searchParams.get("id") || "",
        ),
      );
    if (path === "datasets/projects/permissions" && req.method === "POST")
      return json(await configureProject(user.id, body));
    if (path === "datasets/connection" && req.method === "GET")
      return json(
        await datasets.datasetConnectionStatus(
          user.id,
          req.nextUrl.searchParams.get("id") || "",
        ),
      );
    if (path === "datasets/connect" && req.method === "POST")
      return json(await datasets.datasetConnect(user.id, body));
    if (path === "datasets/import" && req.method === "POST")
      return json(await datasets.datasetImport(user.id, body));
    if (path === "datasets/share" && req.method === "POST")
      return json(await datasets.datasetShare(user.id, body));
    if (path === "leads/drafts" && req.method === "GET")
      return json(await leadDrafts.listDrafts(user.id));
    if (path === "leads/draft" && req.method === "GET")
      return json(
        await leadDrafts.getDraft(
          user.id,
          req.nextUrl.searchParams.get("id") || "",
          req.nextUrl.searchParams.has("pageSize")
            ? {
                offset: Number(req.nextUrl.searchParams.get("offset") || 0),
                pageSize: Number(req.nextUrl.searchParams.get("pageSize")),
                ...(req.nextUrl.searchParams.has("version")
                  ? { version: Number(req.nextUrl.searchParams.get("version")) }
                  : {}),
              }
            : undefined,
        ),
      );
    if (path === "leads/draft" && req.method === "POST")
      return json(await leadDrafts.saveDraft(user.id, body));
    if (path === "leads/draft" && req.method === "DELETE")
      return json(await leadDrafts.deleteDraft(user.id, body));
    if (path === "leads/share-targets" && req.method === "GET")
      return json(await leadDrafts.shareTargets(user.id));
    if (path === "leads/share-list" && req.method === "POST")
      return json(await leadDrafts.shareDraft(user.id, body));
    if (path === "leads/options" && req.method === "GET")
      return json(
        await leads.assignmentOptions(
          user.id,
          req.nextUrl.searchParams.get("workspaceId") || "",
        ),
      );
    if (path === "leads/connect" && req.method === "POST")
      return json(
        await leads.connectSearch(
          user.id,
          z.strictObject({ id: z.uuid() }).parse(body).id,
        ),
      );
    if (path === "leads/searches" && req.method === "GET")
      return json(await leads.listSearches(user.id));
    if (path === "leads/searches" && req.method === "POST")
      return json(await leads.createSearch(user.id, body));
    if (path === "leads/searches" && req.method === "DELETE")
      return json(
        await leads.revokeSearch(
          user.id,
          z.strictObject({ id: z.uuid() }).parse(body).id,
        ),
      );
    if (path === "leads/review" && req.method === "GET")
      return json(
        await leads.review(user.id, req.nextUrl.searchParams.get("id") || ""),
      );
    if (path === "leads/approve" && req.method === "POST")
      return json(await leads.approve(user.id, body));

    if (path === "integrations/ai/writes/options" && req.method === "GET")
      return json(
        await aiWrites.writeOptions(
          user.id,
          req.nextUrl.searchParams.get("grantId") || "",
        ),
      );
    if (path === "integrations/ai/writes/authorize" && req.method === "POST")
      return json(await aiWrites.authorizeWrites(user.id, body));
    if (path === "integrations/ai/writes/revoke" && req.method === "POST")
      return json(
        await aiWrites.revokeWrites(
          user.id,
          z.strictObject({ grantId: z.uuid() }).parse(body).grantId,
        ),
      );
    if (path === "integrations/ai/writes/review" && req.method === "GET")
      return json(
        await aiWrites.reviewForUser(
          user.id,
          req.nextUrl.searchParams.get("id") || "",
        ),
      );
    if (path === "integrations/ai/writes/review" && req.method === "DELETE")
      return json(
        await aiWrites.deleteReview(
          user.id,
          z.strictObject({ reviewId: z.uuid() }).parse(body).reviewId,
        ),
      );
    if (path === "integrations/ai/writes/approve" && req.method === "POST")
      return json(await aiWrites.approve(user.id, body));
    if (path === "integrations/ai/choices" && req.method === "GET")
      return json(
        await ai.choices(
          user.id,
          req.nextUrl.searchParams.get("workspace") || "",
        ),
      );
    if (path === "integrations/ai/authorize" && req.method === "POST")
      return json(await ai.authorize(user.id, body));
    if (path === "integrations/ai/connections" && req.method === "GET")
      return json(await ai.connections(user.id));
    if (path === "integrations/ai/connections" && req.method === "DELETE")
      return json(
        await ai.revoke(
          user.id,
          z.strictObject({ id: z.uuid() }).parse(body).id,
        ),
      );
    if (path === "integrations/autonote/destinations" && req.method === "GET")
      return json(
        await autonote.destinations(
          user.id,
          req.nextUrl.searchParams.get("workspace") || "",
        ),
      );
    if (path === "integrations/autonote/authorize" && req.method === "POST")
      return json(await autonote.authorize(user.id, body));
    if (path === "integrations/autonote/connections" && req.method === "GET")
      return json(await autonote.listGrants(user.id));
    if (path === "integrations/autonote/connections" && req.method === "DELETE")
      return json(await autonote.revokeUser(user.id, String(body.id)));
    if (path === "me/digest/preview" && req.method === "POST")
      return json(await previewDigest(user.id, body));
    if (path === "me/digest" && req.method === "GET")
      return json(await digestPreference(user.id));
    if (path === "me/digest" && req.method === "PATCH")
      return json(await saveDigestPreference(user.id, body));
    if (path === "invites/preview" && req.method === "POST")
      return json(
        await previewInvite(
          z
            .string()
            .regex(/^[a-f0-9]{64}$/)
            .parse(body.token),
        ),
      );
    if (path === "me" && req.method === "GET") {
      const [workspaces, identities, opportunityTypes] = await Promise.all([
        pool().query(
          "SELECT w.*,m.role FROM workspaces w JOIN members m ON m.workspace_id=w.id WHERE m.user_id=$1 ORDER BY w.created_at",
          [user.id],
        ),
        pool().query(
          "SELECT kind,value,verified_at FROM identities WHERE user_id=$1",
          [user.id],
        ),
        pool().query(
          "SELECT label FROM user_opportunity_types WHERE user_id=$1 ORDER BY lower(label),label",
          [user.id],
        ),
      ]);
      return json({
        user,
        features: {
          leads: process.env.CRM_LEADS_ENABLED === "true",
          ai: process.env.AI_CONNECTOR_ENABLED === "true",
        },
        opportunityTypes: opportunityTypes.rows.map((r) => r.label),
        workspaces: workspaces.rows,
        identities: identities.rows,
      });
    }
    if (path === "me" && req.method === "PATCH") {
      const name = z.string().trim().min(1).max(80).parse(body.name);
      await pool().query(
        "UPDATE users SET name=$1 WHERE id=$2 AND merged_into IS NULL",
        [name, user.id],
      );
      return json({ ok: true });
    }
    if (path === "workspaces" && req.method === "POST") {
      const name = z.string().trim().min(1).max(100).parse(body.name);
      const id = randomUUID();
      await transaction(async (db) => {
        await lockActiveAccount(db, user.id);
        await db.query("INSERT INTO workspaces(id,name) VALUES($1,$2)", [
          id,
          name,
        ]);
        await db.query(
          "INSERT INTO members(workspace_id,user_id,role) VALUES($1,$2,'owner')",
          [id, user.id],
        );
      });
      return json({ id }, 201);
    }
    if (path === "invites/accept" && req.method === "POST")
      return json(
        await acceptInvite(
          user.id,
          z
            .string()
            .regex(/^[a-f0-9]{64}$/)
            .parse(body.token),
        ),
      );
    const match = path.match(/^workspaces\/([^/]+)(?:\/(.+))?$/);
    if (match) {
      const [, w, resource] = match;
      z.uuid().parse(w);
      if (resource === "supplier-research" && req.method === "GET") return json(await supplierInventory(user.id, w));
      if (resource === "supplier-research" && req.method === "POST") return json(await prepareSupplier(user.id, w, body));
      if (resource === "revision" && req.method === "GET")
        return json(await workspaceRevision(user.id, w));
      if (!resource && req.method === "GET")
        return json(
          await snapshot(
            user.id,
            w,
            req.nextUrl.searchParams.get("paged") === "1"
              ? {
                  cursor: req.nextUrl.searchParams.get("cursor") || undefined,
                  limit: req.nextUrl.searchParams.has("limit")
                    ? Number(req.nextUrl.searchParams.get("limit"))
                    : undefined,
                }
              : undefined,
          ),
        );
      if (!resource && req.method === "PATCH") {
        const name = z.string().trim().min(1).max(100).parse(body.name);
        await transaction(async (db) => {
          await membership(w, user.id, true, true, db);
          await db.query("UPDATE workspaces SET name=$1 WHERE id=$2", [
            name,
            w,
          ]);
        });
        return json({ ok: true });
      }
      if (resource === "review" && req.method === "POST")
        return json(await workspaceOperation(user.id, w, body));
      if (resource === "manage" && req.method === "POST")
        return json(await workspaceOperation(user.id, w, body, true));
      if (resource === "records" && req.method === "POST")
        return json(await saveRecord(user.id, w, body));
      if (resource === "records" && req.method === "DELETE")
        return json(
          await deleteRecord(
            user.id,
            w,
            z.uuid().parse(body.id),
            z.number().int().positive().parse(body.version),
          ),
        );
      if (resource === "people-contact-research" && req.method === "POST")
        return json(await reviewPeopleContacts(user.id, w, body));
      if (resource === "organization-standing" && req.method === "POST")
        return json(await reviewOrganizationStanding(user.id, w, body));
      if (resource === "import" && req.method === "POST")
        return json(await importRecords(user.id, w, body));
      if (resource === "access" && req.method === "GET")
        return json(await inspectAccess(user.id, w));
      const investorMatch = resource?.match(/^records\/([^/]+)\/investor-research$/);
      if (investorMatch && req.method === "GET")
        return json(await investorProfile(user.id, w, investorMatch[1]));
      const privateMatch = resource?.match(/^records\/([^/]+)\/private-note$/);
      if (privateMatch && req.method === "GET")
        return json(await privateNote(user.id, w, privateMatch[1]));
      const timelineMatch = resource?.match(/^records\/([^/]+)\/timeline$/);
      if (timelineMatch && req.method === "GET")
        return json(await timeline(user.id, w, timelineMatch[1]));
      if (resource === "invites" && req.method === "GET")
        return json(await listInvites(user.id, w));
      if (resource === "invites" && req.method === "DELETE")
        return json(await revokeInvite(user.id, w, z.uuid().parse(body.id)));
      if (resource === "invites" && req.method === "POST")
        return json(await createInvite(user.id, w, body));
      if (resource === "members" && req.method === "PATCH")
        return json(await updateMember(user.id, w, body));
      if (resource === "export" && req.method === "GET") {
        const data = await snapshot(user.id, w);
        return json(
          {
            schema: "bittrees-crm-export.v1",
            exportedAt: new Date().toISOString(),
            ...data,
          },
          200,
          { "Content-Disposition": 'attachment; filename="bittrees-crm.json"' },
        );
      }
    }
    throw new HttpError(404, "Not found.");
  } catch (e) {
    if (e instanceof HttpError) return json({ error: e.message }, e.status);
    if (e instanceof z.ZodError)
      return json(
        {
          error: e.issues
            .map((i) => `${i.path.join(".")}: ${i.message}`)
            .join("; "),
        },
        400,
      );
    if (e instanceof SyntaxError)
      return json({ error: "Invalid request." }, 400);
    console.error(
      "CRM request failed",
      e instanceof Error ? e.message : "Unknown error",
    );
    return json(
      { error: "The service is unavailable. Please try again shortly." },
      503,
    );
  }
}
export { handle as GET, handle as POST, handle as PATCH, handle as DELETE };
