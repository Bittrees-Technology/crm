# CRM postapproval note consent for delayed pickup

Separate, default-off, unmounted CRM stage. The paused issuer keeps its proof schema and uses the same bounded request reader. No production transport, credentials, grant, migration, deploy, automatic status transition, work lease, completion or finalization is provided.

## Composition entry points

Producer: `createWorkflowPostapprovalConsentHandler({env,readCommittedReview})` in `staging/workflow-postapproval-consent-issuer.ts`. Both `CRM_WORKFLOW_ASSIGNMENTS_ENABLED=1` and `CRM_WORKFLOW_POSTAPPROVAL_CONSENT_ENABLED=1` plus an authenticated server-only adapter are required; missing wiring returns 404 before storage. No route imports this module. No environment changes ship.

POST with the existing CRM dataset bearer and signed Roles decision. Strict body:

```text
{version:1,connectionId,assignment:{assignmentId,taskId,taskRevision,projectId,workflowId,workflowRevision,principal},originalRunId,originalRunRevision,destination:"crm-task-note-only",purpose:"crm-note-delayed-pickup"}
```

Assignment ID is the original operation, not a new attempt. No URLs, keys, expiry overrides, content, audience, destination changes or finalization controls are accepted. Cookies, Origin and query strings are rejected.

Roles uses existing `workflow:claim` / workflow execute scope and pinned issuer/key, exact agent credential/runtime lease/digest, tenant/workspace and original operation ID. The fresh signed request MUST bind the NEW purpose-specific parameters exported by `currentNoteConsentParameters(body)`:

```text
{tool:"workflow_crm_postapproval_note_consent",arguments:{connectionId,workflowId,assignmentDigest,originalRunId,originalRunRevision,destination:"crm-task-note-only",purpose:"crm-note-delayed-pickup",operationId:assignmentId}}
```

The original paused `workflow_claim` decision, generic `workflow_crm_task` decision and paused-readback decision do not authorize this issuer. No new Roles action or grant is issued. An eventual broker adapter must deliberately support this parameter contract under already approved scope; availability of a source function is not live Roles authority.

## Trusted committed adapter

`readCommittedReview` receives the same body WITHOUT `purpose`. The staged Workflows source implements the protected readback contract at `/api/task-runs/{originalRunId}/note-review/committed`. This route has not been verified as mounted or reachable in production. Any future adapter must independently authenticate the exact Workflows source using an approved private gateway binding and a separate, current, read-specific `workflow_crm_task` Roles decision. Keep the original claim operation ID for correlation only; never reuse its authorization for a read. The adapter must impose a timeout bounded by the original deadline and a response-size limit before parsing. Never forward the CRM dataset bearer to Workflows, echo a caller-supplied snapshot, or treat an unreachable source as approval. No live adapter or credentials are implemented here.

The actual staged Workflows handler already checks the original committed approval, matching original operation, exact assignment/review/current workflow revisions, current policy stamp and owner grant, pinned device/runtime identity, exactly one queued/running matching job and exactly one matching approval event. Completed/revoked/expired, ambiguous, unstamped or edited scope is held. CRM strictly parses that handler's metadata, cross-checks its binding and current purpose-specific Roles policy, and requires readAt no more than 5 seconds old. It reads twice around the CRM transaction and holds if stable approval metadata changes. Neither read can extend the deadline retained from the earlier read. Each read is at most five seconds old and the proof expires no later than either read's freshness deadline.

The approved finite window is not rewritten. Workflows independently bounds `reviewExpiresAt` by the ORIGINAL review/device/owner deadlines and its fresh read decision. CRM bounds SQL admission and proof expiry by that deadline, existing source binding expiry, current dataset/consent expiry and its fresh Roles decision. It does not update any review, binding, consent, job or expiry. A new read after 30 seconds can succeed while the original window remains open; that is a fresh statement of current consent, not renewed approval or a longer grant.

Inside the source transaction, recheck existing selected-task owner consent (or existing dataset/project grant), membership, active dataset bearer connection, current nonarchived exact task revision/owner/project, Open status and AI draft/review category; exclude supplier evidence. Require source binding `completeTask:false`. Reads follow the existing source consent lock order and absolute SQL deadlines. No intake/materialization, save, note, result receipt or task finish is invoked.

## Exact output and verification

Return `{proof,signature}`, `Cache-Control:no-store`. Exported strict schema `workflowPostapprovalConsentProof` defines:

```text
{version:1,issuer:"https://crm.bittrees.org",audience:"https://mcp.bittrees.org",
 kind:"workflow-note-postapproval-consent",purpose:"crm-note-delayed-pickup",
 assignmentDigest,connectionId,originalRunId,originalRunRevision,originalOperationId,
 runRevision,queuedAt,approvalDigest,policyVersion,policyDigest,
 credentialId,runtimeBindingDigest,runtimeLeaseId,sourceWindowExpiresAt,
 completeTask:false,tenant,workspace,destination:"crm-task-note-only",issuedAt,expiresAt}
```

Sign with the EXISTING CRM source Ed25519 signer, existing assignment-proof domain `Bittrees CRM Workflows assignment proof v1` plus an actual newline and canonical proof JSON. No new key or trust root. Lifetime <=5 seconds and <= every admission deadline. `sourceWindowExpiresAt` is the unchanged original CRM binding expiry; it is not the short proof expiry or an extendable requested TTL.

`approvalDigest` hashes exact stable committed metadata: `{assignmentDigest,connectionId,originalRunId,originalRunRevision,originalOperationId,runRevision,queuedAt,owner,tenant,workspace,credentialId,runtimeBindingDigest,runtimeLeaseId,policyVersion,policyDigest,jobConnectionId,jobIndex,destination}`. Owner is hashed rather than disclosed separately. Volatile readAt and queued-to-running job state are excluded; their freshness/eligibility is separately checked. Exported `workflowPostapprovalApprovalDigest` computes this contract. A digest alone has no authority.

Composition verifier: `verifyWorkflowPostapprovalConsent(packet,{body,approval,sourceWindowExpiresAt},crmPublicKey,now?)`. `approval` MUST be independently authenticated fresh committed Workflows metadata; `sourceWindowExpiresAt` MUST come from the original trusted finite source pin, never from the packet itself. The helper strictly verifies purpose, audience, Ed25519 domain/signature, all exact operation/assignment/run/agent/policy/approval metadata, freshness, <=5-second TTL and all original expiry bounds. It returns only the current-consent proof. It cannot grant permissions or substitute for native acceptance, a work lease, result receipt or write-time source checks.

The current MCP adapter accepts only paused `workflow-note-consent` with the Workflows audience. It therefore rejects this new purpose until a separately reviewed consumer change explicitly adopts the schema and verifier. Do not silently relax the old consumer or relabel the new proof. Native pre-attempt rechecks must obtain fresh source evidence while retaining the original operation and finite window. No MCP or AI files were edited here.

## Evidence and limits

The default CRM CI suite now includes a hermetic test on real loopback Postgres with a random disposable schema, short-lived test signatures, and a typed synthetic committed-response provider. No sibling checkout or provider package is needed. The test drives the actual factory through disabled, stale, wrong-purpose, ambiguous, tampered, revoked and replay outcomes and keeps CRM business rows unchanged. Only the fixture creates or edits its own source data. The test represents a previously queued item with an older synthetic queue timestamp; it does not claim that a scheduler ran or that 30 seconds actually elapsed.

The following separate historical composition evidence used staged Workflows files and is not part of the CRM CI test:

The historical integration fixture uses actual protected CRM issuers and actual Workflows Request handlers/approval/committed SQL against two isolated in-memory PostgreSQL stores (PGlite), synthetic identities and ephemeral signing keys. All outbound fetch is forbidden. Only the fixture deliberately provisions/approves/revokes its own fictional records; issuer/readback calls are checked for zero business mutations.

The regression queues the original run via the actual browser-approval handler using actual paused CRM consent, waits a natural 30 seconds with unchanged clocks, proves the old proof expired and paused renewal is denied, then obtains current postapproval consent through actual committed readbacks. It validates exact signature/purpose/audience/window, current task edit and CRM consent revoke, Workflows revoke/expiry/completed job, wrong Roles purpose/audience/expiry/denial, tampering and validly signed wrong-purpose/wrong-audience/window proofs. It waits for real proof expiry and rejects that proof; a fresh snapshot remains bounded by the unchanged original window. Existing approval consumer rejects this proof before storage. CRM retains zero assignments/results/notes/save receipts; original Workflows queue job is unchanged by issuance.

PGlite does not prove concurrent server PostgreSQL lock behavior. There is no live transport, current production Roles decision, deployed source proof, native pre-attempt adoption or full delayed-pickup chain acceptance. Source locks order local revocation against admitted CRM reads; signed remote decisions/readbacks remain bounded snapshots. No strict instant remote cancellation or zero-after-revoke guarantee is claimed.

The current candidate has a standalone CRM regression and shares only the bounded request reader with the paused issuer. The separate historical composition never established live route reachability or production authorization. The candidate does not mount or enable a service.
