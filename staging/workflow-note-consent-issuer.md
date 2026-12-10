# CRM-owned Workflows note consent issuer (staged, unmounted)

CRM source base: `8b88ec2ad6a4252170135ebbf6bf63631f37e9dd`. Refreshed NAS main is `3a2d66db3d2a434802cb4ccb4cebb9d40afc36f8`; the existing authority/transport dependencies used here are unchanged between those revisions. Workflows checkout HEAD: `4d123ca3e96771115646657f60aadf2745bbe3b7`, with staged note-review changes. Tested lifecycle source SHA256: `6b129457a5f9ff56f2a301a6a3ab67f88b6746d44ad0dbe75c6a035c2fcbdbf2`. Reviewed handoff SHA256: `f120e5a4fd6b1b6c04b389c2948c9e9b2505cdde433ed98f3c0b5756acefbb42`.

## Server entry point and exact request

`createWorkflowNoteConsentHandler({env,readPausedReview})` returns a protected Request/Response handler. No application route imports it. Both `CRM_WORKFLOW_ASSIGNMENTS_ENABLED=1` and the new narrowing flag `CRM_WORKFLOW_NOTE_CONSENT_ENABLED=1` plus a trusted server adapter are required; otherwise 404. No environment settings are changed by this patch.

POST body is strict:

```json
{"version":1,"connectionId":"UUID","assignment":{"assignmentId":"original operation UUID","taskId":"UUID","taskRevision":1,"projectId":"UUID","workflowId":"existing ID","workflowRevision":1,"principal":"agent:UUID"},"originalRunId":"paused run UUID","originalRunRevision":1,"destination":"crm-task-note-only"}
```

Authentication uses the existing dataset bearer in `Authorization: Bearer ...`, plus the existing signed `x-bittrees-roles-decision`. Cookies and Origin are rejected. The Roles decision must be a fresh, allowed `workflow:claim` decision for `workflow_claim` with exact connection/workflow/assignment digest and operationId equal to assignmentId; existing pinned agent credential/runtime lease/digest, tenant/workspace and trust key apply. No caller-supplied key, finalization switch, content, audience, or arbitrary operation is accepted.

The required server-only `readPausedReview` must independently authenticate/read the existing Workflows source and return the strict body fields plus `{ownerId,tenant,workspace,credentialId,runtimeBindingDigest,runtimeLeaseId,operationId,status:"paused",revoked:false,completeTask:false,expiresAt}`. operationId must equal assignmentId. Exact request/review equality and existing CRM binding equality are checked. The callback receives a cloned request, not mutable authorization state. This adapter is deliberately absent by default; no production credential, new trust grant, or synthetic review fallback is provided. It must not echo caller input as evidence. Read once before the CRM transaction and again before returning; any failure/change holds issuance.

## Source authority and output

Inside the existing transaction, acquire the same source migration/consent lock order and recheck existing selected-task owner consent (or existing dataset/project grant), membership, dataset bearer connection and expiry. Check current nonarchived task is the exact owner/project/revision, Open, AI draft/review, not supplier research/preparation. Require existing binding `completeTask:false`. Bound SQL admission and proof expiration by the original Roles/binding/review/source deadlines.

Return only `{proof,signature}` with `Cache-Control:no-store`. Proof fields:

`{version:1,issuer:"https://crm.bittrees.org",audience:"https://workflow.bittrees.org",kind:"workflow-note-consent",assignmentDigest,connectionId,originalRunId,tenant,workspace,destination:"crm-task-note-only",issuedAt,expiresAt}`.

Sign with the existing CRM source Ed25519 signer (`ROLES_ECOSYSTEM_REQUEST_PRIVATE_KEY`, historical variable name), existing domain `Bittrees CRM Workflows assignment proof v1` followed by an actual newline and canonical proof JSON. Lifetime is at most 5 seconds and never exceeds admission deadlines. The strict current consumer does not permit an extra completeTask field: false is enforced before issuance, and destination is the literal note-only capability. Assignment digest includes task/project/revisions/principal/original operation. Original paused run revision is checked by the adapter and Workflows local queue transaction, not encoded separately in the existing proof schema.

The issuer does not call intake, materialize assignments, mutate consent, create drafts/results/notes, queue Workflows jobs or finish CRM tasks. It returns neither instruction nor bearer nor Roles packet. Workflows separately obtains its Roles decision and rechecks original review/device/workflow under local queue locks. This proof is not a work lease, result receipt, completion proof, or new grant. No `tasks.finish` path exists here.

## Ordering limits

Source locks serialize admitted CRM reads with committed CRM consent revocation; work beginning after committed revocation is rejected. Signed Roles decisions and the two trusted review reads are bounded snapshots, not remote locks. Revocation after an admitted source read/proof was signed cannot instantly retract an already issued proof. Queue-time expiry and source checks, then independent result-write checks/receipts, remain mandatory. No strict remote zero-after-revoke guarantee is claimed.

## Validation and release boundary

The normal `npm test` exercises the protected Request handler, existing source authority, ephemeral signing keys and real SQL locks in a unique schema on the existing loopback-only CRM test Postgres service. Its own strict proof shape and signature checks need no sibling checkout. The tests cover default-off/missing adapter, request-size limits, exact operation/agent/credential/lease, expired/denied Roles, wrong source parameters, changed/revoked/expired review, changed task/membership/consent, and lost-reply replay without CRM business-state changes. Network fetch is forbidden.

This test does not execute Workflows queue SQL or validate a production trusted adapter, source signer, Roles decision or deployed app. No production route, database, schema, permissions, credentials, migration or configuration changes.
