# Work Item Contract v1 — CRM source

This feature is additive and default off. `CRM_WORK_ITEMS_ENABLED` must equal `1`, the separately reviewed schema must be applied, and the required signing/trust keys must exist before a governed write can succeed. No startup or serving path applies the schema. This change provisions no key, agent, permission, grant, delivery worker or external transport.

## Scope and compatibility

An ordinary existing `Open` task with a current record version, valid project and owner can be converted by its workspace owner. CRM allocates its permanent `workId` and records an immutable source task reference. The work item's `revision` is the stored work-definition revision (`crm_work_items.work_revision`), initialized to 1. The API view exposes a separate top-level `recordVersion` from `records.version`; conversion/status writes advance only that record version. Legacy tasks remain `Open`/`Done` and keep their original JSON shape. Absent additive fields are rendered as null/empty by consumers rather than inserted into every historical record.

The API stores `workflowId`/`workflowRevision` on task data and the same pins inside `requiredRole`, matching the shared wire contract. Definition changes (sourceRef, role/workflow, criteria, risk or review mode) require another work item; neither API nor SQL updates may silently reuse the pinned definition revision. Text cannot change role authority. Risk, review mode, priority, dependencies, parent/source references, append-only evidence and review state are stored in task data. Signed snapshots include evidence and review state as required by the contract's evidence section.

Statuses are `open -> assigned -> in_progress -> needs_review -> done`; `in_progress` can become `blocked` or `cancelled`, `needs_review` can become `blocked`, and `blocked` can return to `needs_review`. Rejected validation may retain `needs_review` or return to `blocked` and increments `recordVersion` without resetting evidence or changing the work-definition revision. Terminal states do not reopen. Dependencies must be done before assignment. Generic save/import/delete paths cannot create, rewrite, strip or complete governed work items. A separately migrated database trigger also protects direct legacy updates, version increments, immutable pins, evidence prefixes and done-without-decisions. Work IDs and records are retained; use cancellation rather than deletion.

## Minimal source API

All paths use existing CRM session, origin/rate-limit and workspace-owner write permissions; no new permission is introduced. Feature-off paths return 404. Read-by-ID also requires current record visibility. Outbox inspection remains owner-only.

- `POST /api/workspaces/{workspace}/work-items`: `{operationId,taskId,recordVersion,definition}`. `definition` has source, exact requiredRole, acceptanceCriteria, riskClass, reviewMode, priority, dueAt, expiresAt, dependsOn, parentWorkId, autoStart. Optional lists/defaults are bounded. Source task identity/project/revision are loaded from CRM, not supplied in a model output.
- `GET /api/workspaces/{workspace}/work-items/{workId}`: source snapshot/evidence/review state.
- `PATCH /api/workspaces/{workspace}/work-items/{workId}`: `{operationId,recordVersion,status,completion?,validation?}`. Exact operation-ID replay returns the original committed response without replaying a write. Changed payload under that ID conflicts; current authorization is still required. Stale versions conflict.
- `POST /api/workspaces/{workspace}/work-items/{workId}/human-approval`: `{operationId,recordVersion,completion,validatorId,validatorRevision,generatorPrincipal,decision,criteriaResults}`. Requires an existing verified native email/wallet authentication proof no older than 15 minutes, live CRM session, and workspace owner authority. Returns a server-created, finite `approvalRef`; does not mark done or sign on behalf of Workflow.
- `GET /api/workspaces/{workspace}/work-items/outbox?after=0&limit=100`: bounded sequence pagination over immutable signed envelopes. There is no acknowledge, delivery, retry scheduler or public receiver endpoint.

No new MCP tool or agent write surface is published in this phase. A future gateway/source adapter must retain these existing source checks plus its independently reviewed Roles/executor binding. Task text and event payloads remain untrusted data, never authority or commands.

## Signatures and completion

Signatures use the exact domain strings from the shared contract with a literal LF newline and the existing sorted-key canonical JSON helper. Envelopes are `{event,signature,keyId}` for events, completion and validation. Public keys are Ed25519 SPKI PEM; private signing keys use PKCS8 PEM (SPKI is a public-key format). Key IDs are SHA-256 of DER SPKI. Unknown keys and unknown fields deny; no request supplies a trust key.

- CRM signs `work.created` and `work.assigned` once, atomically with the record write, using `CRM_WORK_EVENT_PRIVATE_KEY`. The outbox retains the original event ID, issuedAt, expiresAt and signature for all replays. Payload is `{workItem,autoStart}`. Creation does not trigger unless explicitly autoStart; assignment is the normal trigger. No delivery occurs here.
- CRM verifies completion using `WORKFLOW_WORK_EVENT_PUBLIC_KEY`. Validation keys are the existing reviewed registry `WORK_VALIDATOR_PUBLIC_KEYS_JSON`, an object mapping exact validatorId to SPKI PEM. Registry entries are trusted validator-service identities; adding/provisioning/enrolling those keys is outside this phase, and no production registry is created.
- Both envelopes must match current workId/workRevision, exact workflow pins, runId, resultDigest and evidenceDigest. Accepted validation must satisfy every required criterion and have a validatorPrincipal distinct from generatorPrincipal. Both signed envelopes and decision identities/digests are retained; raw model output is not stored.
- Human validation additionally matches a live CRM approvalRef for that exact tuple, generator, validator/review revision, human principal, decision and criterion-results digest. The independent approval service signs only after authenticated source approval. A body-supplied reference, ordinary login session without verified identity proof, or expired reference is insufficient.
- External-write, financial and governance work requires human review. `agent+human-sample` is conservatively held to human validation for every result until a separately reviewed sampler exists. This phase does not infer a sampling policy or runtime enrollment from text. Agent validator signatures attest the independent validator's identity/process separation; operational enrollment and process isolation remain separately gated, not supplied by an MCP caller.

Freshness follows the contract: new receipts must have issuedAt no older than 15 minutes and not in the future; event lifetime <=24 hours, write-unlocking decisions <=5 minutes. Work/event expiry is never extended. Validation expiry is also bounded by its original decidedAt +5 minutes. A consumed original event can reconcile its original receipt after expiry without starting another run; an expired unseen event cannot start work. A changed envelope under a used event ID conflicts.

## Migration and activation boundary

Preview (does not open a database):

```sh
node_modules/.bin/tsx scripts/migrate-work-items.ts
```

After an operator reviews the exact schema and source database, apply with the existing intended database connection:

```sh
node_modules/.bin/tsx scripts/migrate-work-items.ts --apply-reviewed-schema
```

The schema is not included in the automatic base schema initializer. The explicit command is transactional and uses a separate migration advisory lock. It adds only work-ID, operation, outbox, human-approval and signed-decision tables plus the work-item record guard; it rewrites no historical task. Do not apply it to production as part of this source-only release. Environment activation and key provisioning require their separate review; no environment file is changed by this implementation.

## Verification

`tests/work-items.test.ts` uses fixture Ed25519 keys and a private schema in a dedicated local `crm_test` PostgreSQL database. The receiver lives only in `tests/fixtures/work-event-receiver.ts`: it verifies the pinned CRM key, keeps a durable inbox, conflicts on changed event IDs and creates at most one synthetic run per `(workId,workflowRevision)`. It cannot execute a source write, acquire a work lease, grant permission or deliver externally.

Coverage includes strict schemas, default-off protected API, schema-preview gate, legacy Open/Done, permanent IDs, optimistic writes and concurrent retries, stale/changed operations, invalid transitions, both required decision envelopes, self-validation, mismatched/stale/key/audience/issuer/digest denials, rejection/evidence retention, authenticated human approval references, outbox replay/conflict and owner visibility. Existing tests remain required. Source merge, successful CI and migration review are separate from production activation and the Phase 1 live end-to-end gate.


## Phase 1.8: separate definition and record versions

`workItem.revision` and signed `workRevision` are the stored `work_revision`,
not `records.version`. API views add **top-level** `recordVersion`; it is not
added to the strict signed work-item payload. All create/status/human-approval
mutation bodies require `recordVersion`. The old body field `revision` is
rejected, with no alias or guessing. Source event/work-item revision fields and
`sourceRef.revision` retain their existing contract meanings.

A source-created assigned task starts at recordVersion 1/work revision 1.
`in_progress` advances recordVersion to 2; `needs_review` advances it to 3;
completion/validation signed for the original workRevision 1 may then complete
it at recordVersion 4. Both original envelopes, matching tuple, independent
validator, freshness, criteria and current status are still required. A stale
recordVersion denies even with valid original envelopes. Ordinary task conversion
also starts its work definition at 1 while advancing the preexisting record version.

Human approval references and stored decisions carry a separate `record_version`
binding. A human approval from an earlier status version cannot approve a later
one. Decision rows are keyed by work-definition revision; the done trigger also
requires current record-version bindings and matching signed revision fields.
The registry's definition revision is immutable in this phase: no in-place
editing or implicit successor operation exists. Create a separately reviewed new
work ID for changed sourceRef, role/workflow, criteria, risk or review mode.

The explicit additive migration is:

```sh
node_modules/.bin/tsx scripts/migrate-work-revision.ts
# Only after separate schema review, using the intended database:
node_modules/.bin/tsx scripts/migrate-work-revision.ts --apply-reviewed-schema
```

Apply the existing work-item schema first (and source-intake schema if used),
then this revision migration before activation. It adds `work_revision int not
null default 1 check(work_revision>0)`; PostgreSQL backfills existing work rows to
1 via that default without changing record version/status. It adds separate
record-version binding columns to approval/decision tables and reinstalls the
guard, preserving the intake creation branch when the source schema is present.
It is repeatable and shares the existing migration advisory lock. No serving
path applies it.

Historical signed envelopes, outbox rows, idempotency receipts and decisions are
never renumbered/re-signed to manufacture revision-1 evidence. Existing historical
approval/decision rows lack the new record-version binding and fail closed;
proofs for a different historical work revision remain held for reviewed source
reconciliation/successor work. New decisions store work_revision 1 and the
actual current record version separately. Existing cached operation replies stay
original; callers use a fresh authorized read for current recordVersion. No
production clients, migration, configuration, keys or activation are introduced.
