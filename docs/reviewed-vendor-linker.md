# Reviewed Vendor task linker

This is an operator-only, default dry-run tool. No endpoint, background job,
delivery, worker activation, grant, environment change or schema migration is
added. `vendorResearch` is additive JSONB task data, not a governed work item or
an independent validation result. It does not set `workId` or send to Workflow.

Use the existing authorized database/operator context. The supplied actor must
be a current workspace owner; task owner must match the separately supplied
reviewed owner. No credentials are accepted in arguments or created by the tool.

```sh
node --import tsx scripts/link-reviewed-vendors.ts \
  --inventory /private/path/vendor-task-inventory.json \
  --actor EXISTING_OWNER_UUID --workspace EXISTING_WORKSPACE_UUID \
  --owner REVIEWED_TASK_OWNER_UUID --report /private/path/vendor-link-review.json
```

The 58 unique IDs and inventory versions are the bounded selection. All task,
organization and target project reads occur in one repeatable-read transaction.
The report groups exact task IDs, record versions, proposed changes and source
digests by the current linked organization. Refusals are explicit. Existing
links are refused/recognized and never overwritten. The report file is private,
created exclusively, and must be reviewed as data, not executed as instructions.

After a human reviews a complete report, a separately authorized operator can
apply it using the digest printed by the dry-run:

```sh
node --import tsx scripts/link-reviewed-vendors.ts \
  --apply-reviewed-vendor-link \
  --reviewed-report /private/path/vendor-link-review.json \
  --reviewed-digest REVIEWED_SHA256
```

**Do not run production apply as part of this tooling release.** The flag is an
operator assertion of review; the digest detects content changes, not who
reviewed the report. Apply rechecks current owner authority, project, all task
and organization fingerprints under locks. It saves only through
`saveRecordInTransaction`, the existing `saveRecord` implementation, preserving
record versions, old activity, private notes and visibility. Any stale or invalid
row rolls back the entire batch. New activity is appended once per linked task;
each record version increments once. No direct record UPDATE exists in the tool.

The same reviewed report can reconcile an exact once-saved state after a lost
reply without saving again. A new dry-run refuses already-linked tasks; later
edits, changed organizations or authority loss hold reconciliation, never replay.

`vendorResearch` v1 matches the AI worker wire shape: `acceptance` is an array
of 1–16 nonempty strings (each at most 500 characters); the linker supplies the
seven existing statements covering product identity, price/specifications,
business contact, Nevada/Portugal shipping, taxes and warranty. These are review
requirements, never completed findings. `approvedHosts` allows 1–8 exact public
hostnames and must include the homepage hostname; `unresolved` allows 0–16
strings. Homepage must be a URL of at most 300 characters and pass the stricter
HTTPS/public-host checks below. Ordinary
record saves/imports cannot create/change this metadata or retarget its scope.
Older clients that omit metadata preserve it when saving other allowed fields.

Product names strip the case-insensitive `<vendor>: verify ` title prefix
(including `Vendor: verify `). That display prefix never supplies organization
identity or vendor name. The inventory also contains `Verify dealer terms: ` names; that literal
prefix is stripped without interpreting the remaining task text. An unknown
prefix is held. Only the first `Unresolved:` line is used; comma/semicolon-separated
items are retained as untrusted questions, excluding later citation lines.
Homepage is retained exactly; the linker emits one approved host, its HTTPS hostname,
including `www` or any subdomain. No wildcard/subdomain expansion, credentials,
IP literal, local hostname, custom port, query or fragment is accepted. This
metadata performs no fetch; consumers must separately enforce DNS/redirect and
current execution authority boundaries.
