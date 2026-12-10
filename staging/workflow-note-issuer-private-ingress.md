# CRM note consent ingress, off by default

Two exact Next API entry points map only to their respective private issuer:

- `POST https://crm.bittrees.org/api/private/workflow-note-consent/paused` (Workflows approval caller).
- `POST https://crm.bittrees.org/api/private/workflow-note-consent/committed` (MCP delayed-pickup caller).

The source registration `lib/workflow-note-ingress-registration.ts` is null.
A checked-in deployment from this patch always responds 404 on both POST routes
before reading the body, invoking a provider, or opening the CRM database.
Setting the existing environment flags alone cannot change that. No other
CRM task route or development fallback is mounted.

A future reviewed private deployment must deliberately compile the verified
private host registration and exact one-task pin, and supply its **existing
authenticated transport verifier**. There is no new token protocol; the verifier
must read trusted private-host transport identity, not interpret forwarded
headers as proof or trust a claimed identity from the browser. The two
authorized caller lanes are distinct. No network lookup or source discovery
is permitted until the actual custody path is reviewed. Do not activate these
routes on an unverified deployment or proxy claiming canonical origin.

Only the existing CRM dataset bearer, phase-specific Roles proof and JSON
body reach their matching issuer. Cookies, browser origins, browser fetch
metadata, wrong method/host/path, and query selectors are denied. Exact source
pin, credential/runtime and permission checks stay with the underlying
issuers; no general authority, cached grants, or task mutation is introduced.

Tests directly invoke the two checked-in Next POST handlers and assert 404,
no body read and no outbound transport even with all flags set. A separate
disposable PostgreSQL test invokes the composed real issuers through an
explicit test-only transport, cross-checks phase and caller isolation,
and confirms no CRM business changes. No production credentials, private
host or deployed success are asserted.
