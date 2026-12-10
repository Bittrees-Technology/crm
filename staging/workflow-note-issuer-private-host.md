# Private CRM issuer host adapter (default off, unmounted)

`createPrivateWorkflowNoteIssuerHost({env,pin,ports})` returns two handlers:
`paused(request)` and `committed(request)`. These are server composition
ports, **not** Next routes and not a production credential or storage change.
The disabled flag `CRM_WORKFLOW_PRIVATE_NOTE_HOST_ENABLED`, the pre-existing
assignments flag and the matching phase flags all must be present and enabled.
No existing route imports this module.

The server pin is one existing selected-task consent binding, with
`completeTask:false`, one assignment, and the original Workflows run ID and
revision. The binding must equal the matching configured issuer binding.
The request cannot specify an address, connection, role or shifted expiry
outside that pin. Malformed/missing custody or data never becomes approval.

Workflows uses separate private source endpoints under the canonical authority:

- `POST /api/task-runs/{originalRunId}/note-review/paused`, signed read tool
  `workflow_crm_paused_note_readback`;
- `POST /api/task-runs/{originalRunId}/note-review/committed`, signed read tool
  `workflow_crm_task`.

Both sign only `{connectionId,workflowId,assignmentDigest}` under their
distinct tool discriminator. CRM never forwards the incoming CRM dataset
bearer or incoming consent-issuer Roles proof; it also rejects using the
same bearer for both ports. Both issuer readbacks must have fresh, different
request IDs and exact agent/runtime/scope/operation/policy binding. Their
responses are read-only protected metadata, not model input, a work lease,
an approval automation, or a note-writing API. CRM independently verifies
each payload and reads the current selected-task source in its existing CRM
transaction. It does not materialize a job, write a receipt, or complete a task.

For each outbound operation the host supplies **both** a signed decision
delivery port and a distinct CRM-owned, Workflows-recognized read credential
in an authenticated private transport. No default global fetch or alternate
origin is selected. The adapter enforces a deadline no later than the issuer's
current absolute admission ceiling (and at most 2 seconds per outbound read),
forbids redirects and accepts a bounded 8,000-byte JSON payload from the
exact authenticated destination only. Workflows' returned freshness bound
must not outlive its Roles read decision. The host transport must actually
authenticate the receiving deployment and honor cancellation; matching
the fetch response URL is a defense in depth, not transport authentication.
No settings, tokens or production probes are included.

The standalone test exercises both actual CRM issuers and the source
transaction against a disposable loopback PostgreSQL fixture. Only the
Workflows/decision transports and fictional review payloads are synthetic.
Negative cases reject reused/wrong-purpose/wrong-policy decisions, excessive
or misrouted replies, expired authority, held transport, duplicate bearer and
run mismatch without modifying CRM business records.

Still missing for a controlled deployment: deliberate CRM private ingress
mount for the two handler functions, authenticated exact Workflows private
source reachability, a **CRM-dedicated** inbound read credential accepted by
that deployment (never duplicate the existing generic device bearer), and
a native/service ability to issue the two distinct read-purpose decisions
for the one current production role/agent/runtime pin. The module does not
turn on Workflows or make any of those bindings exist.
