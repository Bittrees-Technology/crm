import { createPublicKey, verify, type KeyObject } from "node:crypto";
import { z } from "zod";
import {
  CRM_NOTE_INGRESS,
  type ReviewedCrmNoteIngress,
} from "./workflow-note-issuer-private-ingress";

const team = "bittrees-tech";
const ownerId = "team_5EGk9VVROK20lVlaEtPkZe50";
const issuer = "https://oidc.vercel.com/" + team;
const providerKeys = issuer + "/.well-known/jwks";
const teamAudience = "https://vercel.com/" + team;
const crmOrigin = "https://crm.bittrees.org";
const source = {
  paused: {
    project: "bittrees-workflow",
    projectId: "prj_SrstaxzosGbxgHbE0kxA0QIeQBqx",
    peer: "workflow-note-approval",
  },
  committed: {
    project: "bittrees-mcp",
    projectId: "prj_dyKwSkVkZiafZMpxIkYsTDTmusb0",
    peer: "mcp-note-delayed-pickup",
  },
} as const;
const headerName = "x-bittrees-crm-service-oidc";
const maxTokenBytes = 8192;
const maxKeysBytes = 16384;
const keyFreshnessMs = 60000;
const failureBackoffMs = 10000;
const maxIssueAgeSeconds = 30;
const futureSkewSeconds = 2;

const deployment = z
  .string()
  .regex(/^dpl_[a-zA-Z0-9]+$/)
  .max(128);
const reviewed = z.strictObject({ paused: deployment, committed: deployment });
const keyId = z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/);
const uint = z.int().nonnegative();
const encoded = z.string().regex(/^[A-Za-z0-9_-]+$/);
const jwsHeader = z.strictObject({
  alg: z.literal("RS256"),
  typ: z.literal("JWT"),
  kid: keyId,
});
// Vercel's changelog documents an actor carrying original audience and
// issued-at; the exact nested field spellings remain a fixture assumption
// until an approved protected deployment verifies a real exchange.
const claimsSchema = z.object({
  iss: z.literal(issuer),
  aud: z.string(),
  sub: z.string(),
  owner: z.literal(team),
  owner_id: z.literal(ownerId),
  project: z.string(),
  project_id: z.string(),
  deployment_id: deployment,
  environment: z.literal("production"),
  iat: uint,
  nbf: uint,
  exp: uint,
  act: z.object({ aud: z.literal(teamAudience), iat: uint }),
});
const keySchema = z.object({
  kid: keyId,
  kty: z.literal("RSA"),
  alg: z.literal("RS256"),
  use: z.literal("sig"),
  n: encoded.min(342).max(683),
  e: encoded.max(12),
});

function bytes(part: string) {
  const b = Buffer.from(part, "base64url");
  if (!b.length || b.toString("base64url") !== part)
    throw Error("Invalid encoding.");
  return b;
}
function decode(part: string) {
  return JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(bytes(part)),
  );
}

async function parseKeys(response: Response, signal: AbortSignal) {
  if (
    response.status !== 200 ||
    response.redirected ||
    response.url !== providerKeys ||
    !/^application\/json(?:\s*;|$)/i.test(
      response.headers.get("content-type") ?? "",
    )
  )
    throw Error("Invalid JWKS response.");
  const age = response.headers.get("age");
  const length = response.headers.get("content-length");
  if (age !== null && (!/^\d+$/.test(age) || Number(age) > 3600))
    throw Error("Stale JWKS response.");
  if (
    length !== null &&
    (!/^\d+$/.test(length) || Number(length) > maxKeysBytes)
  )
    throw Error("Large JWKS response.");
  const reader = response.body?.getReader();
  if (!reader) throw Error("Missing JWKS response.");
  const chunks: Uint8Array[] = [];
  let count = 0,
    done = false;
  const cancel = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    signal.throwIfAborted();
    while (!done) {
      const part = await reader.read();
      signal.throwIfAborted();
      done = part.done;
      if (part.value) {
        count += part.value.byteLength;
        if (count > maxKeysBytes) throw Error("Large JWKS response.");
        chunks.push(part.value);
      }
    }
    const raw = z
      .object({ keys: z.array(z.unknown()).min(1).max(16) })
      .parse(
        JSON.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(
            Buffer.concat(chunks),
          ),
        ),
      );
    const keys = new Map<string, KeyObject>();
    for (const candidate of raw.keys) {
      if (
        candidate === null ||
        typeof candidate !== "object" ||
        ["d", "p", "q", "dp", "dq", "qi", "oth"].some((name) =>
          Object.hasOwn(candidate, name),
        )
      )
        throw Error("Unsafe JWKS entry.");
      const j = keySchema.parse(candidate);
      if (keys.has(j.kid)) throw Error("Duplicate JWKS entry.");
      const key = createPublicKey({
        key: { kty: j.kty, n: j.n, e: j.e },
        format: "jwk",
      });
      if (
        key.asymmetricKeyType !== "rsa" ||
        (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048
      )
        throw Error("Invalid JWKS key.");
      keys.set(j.kid, key);
    }
    return keys;
  } finally {
    signal.removeEventListener("abort", cancel);
    if (!done) cancel();
  }
}

function fixedProviderCache(fetchKeys: typeof fetch, clock: () => number) {
  let cache: Map<string, KeyObject> | null = null;
  let expires = 0,
    nextAttempt = 0;
  let pending: Promise<Map<string, KeyObject> | null> | null = null;
  return async () => {
    const now = clock();
    if (cache && now < expires) return cache;
    if (pending) return pending;
    if (now < nextAttempt) return null;
    cache = null;
    nextAttempt = now + failureBackoffMs;
    pending = (async () => {
      const signal = AbortSignal.timeout(700);
      let abort = () => {};
      try {
        const keys = await Promise.race([
          new Promise<never>((_, reject) => {
            abort = () => reject(Error("JWKS timed out."));
            signal.addEventListener("abort", abort, { once: true });
          }),
          (async () => {
            const response = await fetchKeys(providerKeys, {
              method: "GET",
              cache: "no-store",
              redirect: "error",
              credentials: "omit",
              headers: {
                accept: "application/json",
                "cache-control": "no-cache",
              },
              signal,
            });
            signal.throwIfAborted();
            return await parseKeys(response, signal);
          })(),
        ]);
        signal.throwIfAborted();
        cache = keys;
        expires = clock() + keyFreshnessMs;
        return keys;
      } catch {
        return null;
      } finally {
        signal.removeEventListener("abort", abort);
      }
    })().finally(() => {
      pending = null;
    });
    return pending;
  };
}

function fresh(claims: z.infer<typeof claimsSchema>, time: number) {
  const now = Math.floor(time / 1000);
  return (
    Number.isSafeInteger(now) &&
    claims.nbf <= now &&
    claims.exp > now &&
    claims.exp > claims.iat &&
    claims.iat <= now + futureSkewSeconds &&
    claims.iat >= now - maxIssueAgeSeconds &&
    claims.act.iat <= claims.iat &&
    claims.exp - claims.act.iat <= 7200
  );
}

/** Dormant, read-only verifier proposal: no default fetch, token issuance or
 * ingress registration. The source pin must name each admitted deployment. */
export function createDormantVercelNotePeerVerifier({
  reviewedDeployments,
  fetchProviderKeys,
  clock = Date.now,
}: {
  reviewedDeployments: unknown;
  fetchProviderKeys: typeof fetch;
  clock?: () => number;
}): ReviewedCrmNoteIngress["authenticatePrivatePeer"] {
  const pins = reviewed.safeParse(reviewedDeployments);
  const keys = fixedProviderCache(fetchProviderKeys, clock);
  return async ({ phase, request, signal }) => {
    if (
      !pins.success ||
      pins.data.paused === pins.data.committed ||
      signal.aborted ||
      !Object.hasOwn(source, phase)
    )
      return null;
    const policy = source[phase];
    const target = crmOrigin + CRM_NOTE_INGRESS[phase];
    if (request.method !== "POST" || request.url !== target) return null;
    const token = request.headers.get(headerName);
    if (
      !token ||
      token.length > maxTokenBytes ||
      !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)
    )
      return null;
    try {
      const [head, payload, signature] = token.split(".");
      const h = jwsHeader.parse(decode(head)),
        c = claimsSchema.parse(decode(payload));
      if (
        c.aud !== target ||
        c.project !== policy.project ||
        c.project_id !== policy.projectId ||
        c.sub !==
          `owner:${team}:project:${policy.project}:environment:production` ||
        c.deployment_id !== pins.data[phase] ||
        !fresh(c, clock())
      )
        return null;
      const publicKey = (await keys())?.get(h.kid);
      // An unrecognized kid does not cause caller-driven fetches; normal TTL
      // refresh picks up overlapping keys, and expiry never serves stale keys.
      if (
        !publicKey ||
        signal.aborted ||
        !fresh(c, clock()) ||
        !verify(
          "RSA-SHA256",
          Buffer.from(head + "." + payload),
          publicKey,
          bytes(signature),
        )
      )
        return null;
      return policy.peer;
    } catch {
      return null;
    }
  };
}
