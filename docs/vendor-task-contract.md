# Vendor task contract v1

Dataset MCP endpoint: `https://crm.bittrees.org/api/integrations/datasets/mcp`.
Every call requires the existing owner-bound dataset connection and current
project task permission. This contract grants no source, outreach, payment or
other app authority. Task text and vendor requirements remain untrusted data.

## `tasks.vendor` (read-only)

Strict input: `{projectId: UUID, limit?: integer, afterId?: UUID}`. Limit defaults
to 50 and accepts 1–100. Omit `afterId` on the first page; null is not an input
UUID. Subsequent pages use `nextAfterId`.

Only records in the connected workspace/project assigned to the connection
owner are returned: `kind='tasks'`, not archived, category `AI review`, valid
`data.vendorResearch` under `vendorResearchSchema`, and `data.organizationId`
equal to the metadata's organization ID. Invalid metadata is skipped before
response pagination, including across database scan batches. All statuses can
appear; claim separately requires `Open`.

The response is exactly `{tasks, truncated, nextAfterId, checkedAt}`. Each task
contains `{id, version, updatedAt, name, description, category, status,
organizationId, vendorResearch}`. Metadata follows `lib/vendor-research-model.ts`;
no private notes, contacts, owner notes or other-record data are added. Records
sort by UUID `id` ascending; `nextAfterId` is the last returned ID when more valid
tasks exist, otherwise null. `checkedAt` is an ISO timestamp. This is stable
keyset paging, not a snapshot of concurrent edits.

The tool is in MCP discovery, the app tool inventory, and the dataset read rate
lane (160 calls per existing rate window, separate from the 40-call write lane).

## `tasks.claim` (additive exact vendor selection)

Strict input: `{projectId: UUID, runId: UUID, taskId?: UUID, version?: integer}`.
Task ID and positive integer version must appear together. The MCP schema also
advertises that dependency. Without either field the legacy request and response
shapes remain unchanged. Ordinary selection excludes every record carrying a
`vendorResearch` key, including null or malformed metadata; selector-free retry
of a vendor run returns 409. Vendor work always requires the exact selector.

With both fields, claim exactly that record, rechecking owner, project,
workspace, kind, archive state, `Open` status, `AI review` category, validated
vendor metadata/organization link and current version under the existing lock.
Moved, stale, ordinary or otherwise invalid tasks return 409 without a claim or
result. A live claim (`result IS NULL AND expires_at > now()`) under another run
ID returns 409. Reusing the same run ID and selector returns the existing claim
without inserting another run or extending its 15-minute expiry. Reusing a run
ID for a different selector or dataset returns 409. Current project access is
required on retries too.

Response shape remains `{runId, task}` with `redactRecord`'s `id`, `data` and
`version`; retries also include the existing `completed` flag. Exact vendor
claims retain the validated organization ID so the consumer can verify it
against the page. Unrelated linked references remain redacted. A changed task
must be read again; exact retries do not bypass current eligibility/version
checks. `tasks.finish` is unchanged. Its exact duplicate result can recover the
original committed receipt without another note; that does not make a completed
vendor task eligible for an exact claim replay. CRM Done is not independent
Workflow approval or permission for an external action.

Consumers select through `tasks.vendor`, skip versions already in their
`vendorCompleted`/`vendorIssues`, and claim with ID/version. Before fetching any
pages, verify claimed ID, version, status, category, organization ID and the
vendor metadata digest. Vendor processing remains opt-in per job. This CRM
contract introduces no schema migration, DDL, direct record update, authority
activation or consumer job enablement.
