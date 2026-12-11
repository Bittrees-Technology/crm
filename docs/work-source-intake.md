# Source-originated work v1.1

`POST /api/integrations/work-items/intake` is a signed service route. Both
`CRM_WORK_ITEMS_ENABLED=1` and `CRM_WORK_SOURCE_INTAKE_ENABLED=1` are required;
otherwise it returns 404 before opening storage. It never uses a CRM session,
cookie, browser Origin or bearer as a substitute for the source signature. Cookie
and Origin headers, query strings, compressed/non-JSON input, oversized bodies,
unknown fields and unsupported methods deny.

The strict `{event,signature,keyId}` envelope uses Ed25519, domain
`Bittrees Work Item Event v1\n` (literal newline), and sorted canonical JSON.
Verification covers the original event before schema normalization. Normalized
signed values are rejected rather than silently changing the signed content.
Only `work.created`, work revision 1 and audience `https://crm.bittrees.org` are
accepted. The issuer must be an exact HTTPS origin with a pinned SPKI public key;
key ID is SHA-256 DER SPKI. A source may not use the CRM event signing key.
Freshness and the original event/work expiry are rechecked during admission.
Even an identical replay requires fresh signatures, current trust and mapping.
Expired/uncertain deliveries hold for source reconciliation; this adds no retry
worker, receipt recovery route or expiry renewal.

## Reviewed configuration format

These are schema examples, not provisioned configuration. Neither file nor
environment configuration is changed by this implementation.

`WORK_SOURCE_PUBLIC_KEYS_JSON` is an object keyed by exact issuer:

```json
{"https://index.bittrees.org":"-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----\n"}
```

`WORK_SOURCE_MAPPINGS_JSON` is keyed by exact issuer, then SHA-256 of
`canonical(sourceRef)`. Each mapping repeats the complete exact sourceRef and
pins the source enum and existing CRM scope. There are no wildcard/prefix rules.

```json
{
  "https://index.bittrees.org": {
    "<sha256(canonical(sourceRef))>": {
      "source": "index",
      "sourceRef": {
        "kind": "index-correction",
        "id": "00000000-0000-4000-8000-000000000001",
        "siteId": "news",
        "pageUrl": "https://index.bittrees.org/about/news",
        "contentRevision": "<64 lowercase hex characters>",
        "sourceUrl": "https://example.test/evidence"
      },
      "workspaceId": "00000000-0000-4000-8000-000000000002",
      "projectId": "00000000-0000-4000-8000-000000000003",
      "ownerId": "00000000-0000-4000-8000-000000000004"
    }
  }
}
```

The mapped owner must still be an active, unmerged workspace owner and the mapped
project must exist and be unarchived in that workspace. This conservative use of
existing owner checks creates no permission or Roles grant. Source-named
workspace/project/owner IDs must match; a sourceRef projectId, where present,
must also match. Missing/revoked mappings deny, and changed mappings cannot
reroute an already registered work ID. Admission scope does not grant execution.

Recognized refs are strict `task`, `index-correction`, `agent-task`,
`research-contribution` and `news-briefing` unions from the shared contract. Unknown kinds hold.
Source fields, role/workflow pins, criteria, risk/review mode and priority are
required. External-write, financial and governance work requires human review.
CRM accepts only initial open/assigned status, empty evidence and pending review
if supplied; it always writes assigned, revision 1, evidence [] and pending.
Missing autoStart defaults to false. Completion, accepted review and other
extra fields deny. Existing CRM record normalization applies to title/description.

## Atomic registry and outbox

One transaction creates an ordinary task (AI review category), registers the
source-proposed work ID, materializes governed revision 1 and signs one canonical
CRM `work.assigned` outbox event with full work item and sourceRef. The emitted
issuer is CRM, audience is Workflow, and event ID is new; work ID/revision remain
the source's original values. Work/event expiry cannot exceed source admission
expiry. No transport delivers the outbox here.

Advisory event/work locks plus unique database keys serialize concurrent retries.
Same event envelope returns its original response. A new event ID with identical
source payload returns the same original task/work item/outbox receipt. Changed
content under either event ID or work ID conflicts, including optional-field
differences: comparisons use original signed payload content, not a model's
semantic equivalence. Replays never reset a task that has advanced since intake.
Source provenance stores exact reference and digests, not raw model results.

## Explicit migration

Apply the existing reviewed work-item schema first. This separate additive
migration adds nullable provenance columns, source-event receipt table and a
narrow creation branch in the existing task guard. Historical tasks are not
rewritten; later governed mutations retain existing revision/completion guards.

Preview without any database connection:

```sh
node_modules/.bin/tsx scripts/migrate-work-source.ts
```

Only after separate schema review, using the intended existing database:

```sh
node_modules/.bin/tsx scripts/migrate-work-source.ts --apply-reviewed-schema
```

No production migration, flag activation, key provisioning, source enrollment or
external delivery is part of this source release.

## Fixture provenance and limitations

`tests/fixtures/index-93fd66f/provenance.json` records exact Index main commit and
SHA-256 of four unmodified source files. Tests invoke its real correction work
builder, pilot producer and Ed25519 signer with ephemeral fixture keys. The old
Index main event (`work.assigned`, audience Workflow) is retained as a rejection
case. The v1.1 positive fixture changes only eventType, audience and optional
autoStart before signing with that same Index helper, preserving the actual
work-item shape, sourceRef and acceptance criteria. This is not a claim that the
parallel Index or Workflow release is complete. No Index files are modified.

Phase 1.8 adds a top-level `recordVersion` to the intake/read response, initially
1. Signed `workItem.revision`/event `workRevision` remain definition revision 1
while later status versions advance separately. Apply the separately reviewed
`migrate-work-revision.ts --apply-reviewed-schema` after the existing schemas
before activation. Status and human-approval callers must send `recordVersion`,
not `revision`; see work-item-contract-v1.md. No production migration is part of
this release.


### News briefing references

News uses `{kind:"news-briefing",cid,revision,publicationId}`: `cid` is an opaque
string of 1–128 characters, `revision` is a positive integer identifying the
source briefing revision, and `publicationId` is a UUID. The object is strict;
no generic `id` or extra field is accepted. No CID lookup or content fetch occurs.
The exact issuer `https://news.bittrees.org` must have its reviewed pinned key and
an exact mapping whose full sourceRef hash includes CID, source revision and
publication ID. A changed reference needs its own reviewed mapping; changing it
under an already registered event/work identity still conflicts. The source enum
must match the mapping's `news` value.

News sends `work.created` to CRM, with human review for external-write work.
CRM alone emits the canonical `work.assigned` event to Workflow; the News envelope
cannot target Workflow at this intake route. Empty evidence/pending review and
assigned work-definition revision 1 remain CRM-owned. This JSON variant requires
no new database migration, key provisioning or activation, and does not change
the existing News/Acer trigger or any downstream publication behavior.
