import { createPrivateWorkflowNoteIssuerHost } from "./workflow-note-issuer-private-host";
import { readBoundedNoteConsentBody } from "./workflow-note-consent-body";

export const CRM_NOTE_INGRESS = {
  paused: "/api/private/workflow-note-consent/paused",
  committed: "/api/private/workflow-note-consent/committed",
} as const;
const crmOrigin = "https://crm.bittrees.org";
type Phase = keyof typeof CRM_NOTE_INGRESS;
const expectedPeer = {
  paused: "workflow-note-approval",
  committed: "mcp-note-delayed-pickup",
} as const;
type Peer = (typeof expectedPeer)[Phase];
type Options = NonNullable<
  Parameters<typeof createPrivateWorkflowNoteIssuerHost>[0]
>;
export type ReviewedCrmNoteIngress = Options & {
  // Must consult the hosting layer's authenticated private transport identity,
  // not a caller-supplied forwarded host, header, role or client assertion.
  authenticatePrivatePeer(input: {
    phase: Phase;
    request: Request;
    signal: AbortSignal;
  }): Promise<Peer | null>;
};

const deny = (status = 404) =>
  new Response(null, { status, headers: { "cache-control": "no-store" } });

/** Private ingress registration is source/build-owned and null by default.
 * Do not populate it from request data or an environment-only switch. */
export function createPrivateWorkflowNoteIssuerIngress(
  reviewed: ReviewedCrmNoteIngress | null = null,
) {
  const authenticate = reviewed?.authenticatePrivatePeer;
  const source =
    reviewed?.pin && reviewed.ports && authenticate
      ? createPrivateWorkflowNoteIssuerHost(reviewed)
      : null;
  const handler = (phase: Phase) => async (request: Request) => {
    const env = reviewed?.env ?? process.env;
    if (
      !source ||
      !authenticate ||
      env.CRM_WORKFLOW_ASSIGNMENTS_ENABLED !== "1" ||
      env.CRM_WORKFLOW_PRIVATE_NOTE_HOST_ENABLED !== "1" ||
      env[
        phase === "paused"
          ? "CRM_WORKFLOW_NOTE_CONSENT_ENABLED"
          : "CRM_WORKFLOW_POSTAPPROVAL_CONSENT_ENABLED"
      ] !== "1"
    )
      return deny();
    try {
      if (
        request.method !== "POST" ||
        request.url !== crmOrigin + CRM_NOTE_INGRESS[phase] ||
        request.headers.has("origin") ||
        request.headers.has("cookie") ||
        request.headers.has("sec-fetch-site") ||
        !/^application\/json(\s*;|$)/i.test(
          request.headers.get("content-type") ?? "",
        ) ||
        !/^Bearer [a-f0-9]{64}$/.test(
          request.headers.get("authorization") ?? "",
        ) ||
        !/^[A-Za-z0-9_-]{1,16384}$/.test(
          request.headers.get("x-bittrees-roles-decision") ?? "",
        )
      ) {
        return deny(403);
      }
      const signal = AbortSignal.any([
        request.signal,
        AbortSignal.timeout(1000),
      ]);
      let onAbort = () => {};
      try {
        const frame = await Promise.race([
          new Promise<never>((_, reject) => {
            onAbort = () =>
              reject(new Error("Private note ingress timed out."));
            signal.addEventListener("abort", onAbort, { once: true });
          }),
          (async () => {
            signal.throwIfAborted();
            const peer = await authenticate({ phase, request, signal });
            signal.throwIfAborted();
            if (peer !== expectedPeer[phase]) return null;
            return await readBoundedNoteConsentBody(request, signal);
          })(),
        ]);
        signal.throwIfAborted();
        if (frame === null) return deny(403);
        return await source[phase](
          new Request(request.url, {
            method: "POST",
            headers: {
              authorization: request.headers.get("authorization")!,
              "x-bittrees-roles-decision": request.headers.get(
                "x-bittrees-roles-decision",
              )!,
              "content-type": "application/json",
            },
            body: frame,
            signal: request.signal,
          }),
        );
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
    } catch {
      return deny(403);
    }
  };
  return { paused: handler("paused"), committed: handler("committed") };
}
