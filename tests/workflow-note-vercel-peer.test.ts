import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { CRM_NOTE_INGRESS } from "../staging/workflow-note-issuer-private-ingress";
import { createDormantVercelNotePeerVerifier } from "../staging/workflow-note-vercel-peer";

const issuer = "https://oidc.vercel.com/bittrees-tech";
const keysUrl = issuer + "/.well-known/jwks";
const teamAudience = "https://vercel.com/bittrees-tech";
const origin = "https://crm.bittrees.org";
const clockStart = 1796932800000;
const pins = { paused: "dpl_reviewedA", committed: "dpl_reviewedB" };
type Phase = keyof typeof pins;
// The clocks and claim mutation vectors are deterministic; the ephemeral
// fixture signing material is deliberately never saved.
const a = generateKeyPairSync("rsa", { modulusLength: 2048 });
const b = generateKeyPairSync("rsa", { modulusLength: 2048 });
const publicKey = (key: KeyObject, kid: string) => ({
  ...key.export({ format: "jwk" }),
  kid,
  alg: "RS256",
  use: "sig",
});
const project = {
  paused: ["bittrees-workflow", "prj_SrstaxzosGbxgHbE0kxA0QIeQBqx"],
  committed: ["bittrees-mcp", "prj_dyKwSkVkZiafZMpxIkYsTDTmusb0"],
} as const;
const target = (phase: Phase) => origin + CRM_NOTE_INGRESS[phase];
const encode = (x: unknown) =>
  Buffer.from(JSON.stringify(x)).toString("base64url");
function token(
  phase: Phase,
  time: number,
  changes: Record<string, unknown> = {},
  settings: {
    kid?: string;
    key?: KeyObject;
    header?: Record<string, unknown>;
  } = {},
) {
  const now = Math.floor(time / 1000);
  const header = encode({
    alg: "RS256",
    typ: "JWT",
    kid: settings.kid ?? "first",
    ...settings.header,
  });
  const claims = encode({
    iss: issuer,
    aud: target(phase),
    sub: `owner:bittrees-tech:project:${project[phase][0]}:environment:production`,
    owner: "bittrees-tech",
    owner_id: "team_5EGk9VVROK20lVlaEtPkZe50",
    project: project[phase][0],
    project_id: project[phase][1],
    deployment_id: pins[phase],
    environment: "production",
    nbf: now - 50,
    iat: now - 2,
    exp: now + 250,
    act: { aud: teamAudience, iat: now - 50 },
    ...changes,
  });
  return (
    header +
    "." +
    claims +
    "." +
    sign(
      "RSA-SHA256",
      Buffer.from(header + "." + claims),
      settings.key ?? a.privateKey,
    ).toString("base64url")
  );
}
function request(phase: Phase, jwt: string, url = target(phase)) {
  return new Request(url, {
    method: "POST",
    headers: { "x-bittrees-crm-service-oidc": jwt },
  });
}
function taggedResponse(response: Response, url = keysUrl) {
  Object.defineProperty(response, "url", { value: url });
  return response;
}

test("exact phase and exchanged workload audience; signed claims cannot cross lanes or tiers", async () => {
  let reads = 0;
  const authenticate = createDormantVercelNotePeerVerifier({
    reviewedDeployments: pins,
    clock: () => clockStart,
    fetchProviderKeys: async (url, init) => {
      reads++;
      assert.equal(url, keysUrl);
      assert.equal(init?.redirect, "error");
      assert.equal(init?.credentials, "omit");
      assert.equal(new Headers(init?.headers).has("authorization"), false);
      return taggedResponse(
        Response.json({ keys: [publicKey(a.publicKey, "first")] }),
      );
    },
  });
  const call = (phase: Phase, jwt: string, url?: string) =>
    authenticate({
      phase,
      request: request(phase, jwt, url),
      signal: new AbortController().signal,
    });
  for (const claims of [
    { aud: teamAudience },
    { aud: [target("paused")] },
    { iss: "https://oidc.vercel.com" },
    {
      sub: "owner:bittrees-tech:project:bittrees-workflow:environment:preview",
    },
    { environment: "development" },
    { owner_id: "team_other" },
    { project_id: "prj_other" },
    { deployment_id: "dpl_previous" },
    { deployment_id: undefined },
    { act: undefined },
    { act: { aud: "https://different-audience.test", iat: 1 } },
    { act: { aud: teamAudience, iat: Math.floor(clockStart / 1000) + 1 } },
    { iat: Math.floor(clockStart / 1000) - 31 },
    { nbf: Math.floor(clockStart / 1000) + 1 },
    { iat: Math.floor(clockStart / 1000) + 3 },
    { exp: Math.floor(clockStart / 1000) },
    { exp: Math.floor(clockStart / 1000) + 7201 },
  ]) {
    assert.equal(
      await call("paused", token("paused", clockStart, claims)),
      null,
      JSON.stringify(claims),
    );
  }
  assert.equal(
    await call(
      "committed",
      token("paused", clockStart, { aud: target("committed") }),
    ),
    null,
  );
  assert.equal(
    await call(
      "paused",
      token("paused", clockStart),
      target("paused") + "?next=1",
    ),
    null,
  );
  assert.equal(
    await call(
      "paused",
      token(
        "paused",
        clockStart,
        {},
        { header: { jku: "https://untrusted.invalid" } },
      ),
    ),
    null,
  );
  assert.equal(
    await call(
      "paused",
      token("paused", clockStart, {}, { header: { alg: "HS256" } }),
    ),
    null,
  );
  assert.equal(
    reads,
    0,
    "structurally rejected credentials never load remote keys",
  );
  assert.equal(
    await call("paused", token("paused", clockStart)),
    "workflow-note-approval",
  );
  assert.equal(
    await call("committed", token("committed", clockStart)),
    "mcp-note-delayed-pickup",
  );
  assert.equal(
    await call(
      "committed",
      token("committed", clockStart, {}, { key: b.privateKey }),
    ),
    null,
  );
  assert.equal(reads, 1);
});

test("one bounded cache refresh adopts rotation, never serves expired cache or refreshes for unknown kid", async () => {
  let now = clockStart,
    attempts = 0,
    responseKeys = [publicKey(a.publicKey, "first")];
  let outage = false;
  const authenticate = createDormantVercelNotePeerVerifier({
    reviewedDeployments: pins,
    clock: () => now,
    fetchProviderKeys: async () => {
      attempts++;
      if (outage) throw Error("unavailable");
      return taggedResponse(Response.json({ keys: responseKeys }));
    },
  });
  const check = (jwt: string) =>
    authenticate({
      phase: "paused",
      request: request("paused", jwt),
      signal: new AbortController().signal,
    });
  const first = token("paused", now);
  assert.deepEqual(
    await Promise.all([check(first), check(first), check(first)]),
    Array(3).fill("workflow-note-approval"),
  );
  assert.equal(attempts, 1);
  responseKeys = [publicKey(b.publicKey, "second")];
  for (let i = 0; i < 3; i++)
    assert.equal(
      await check(
        token("paused", now, {}, { kid: "second", key: b.privateKey }),
      ),
      null,
    );
  assert.equal(attempts, 1);
  now += 60000;
  outage = true;
  assert.equal(
    await check(token("paused", now)),
    null,
    "no stale approval after expiry",
  );
  assert.equal(await check(token("paused", now)), null, "negative backoff");
  assert.equal(attempts, 2);
  now += 10000;
  outage = false;
  assert.equal(
    await check(token("paused", now, {}, { kid: "second", key: b.privateKey })),
    "workflow-note-approval",
  );
  assert.equal(await check(token("paused", now)), null);
  assert.equal(attempts, 3);
});

test("failed/no pins, redirected or oversized key source and private JWK material deny", async () => {
  const jwt = token("paused", clockStart),
    signal = new AbortController().signal;
  for (const response of [
    () =>
      taggedResponse(
        Response.json({ keys: [publicKey(a.publicKey, "first")] }),
        "https://other.invalid/jwks",
      ),
    () =>
      taggedResponse(
        Response.json(
          { keys: [publicKey(a.publicKey, "first")] },
          { headers: { age: "3601" } },
        ),
      ),
    () =>
      taggedResponse(
        Response.json({
          keys: [
            publicKey(a.publicKey, "first"),
            publicKey(b.publicKey, "first"),
          ],
        }),
      ),
    () =>
      taggedResponse(
        Response.json({
          keys: [publicKey(a.publicKey, "first")],
          padding: "x".repeat(17000),
        }),
      ),
    () =>
      taggedResponse(
        Response.json({
          keys: [
            {
              ...a.privateKey.export({ format: "jwk" }),
              kid: "first",
              alg: "RS256",
              use: "sig",
            },
          ],
        }),
      ),
  ]) {
    const authenticate = createDormantVercelNotePeerVerifier({
      reviewedDeployments: pins,
      clock: () => clockStart,
      fetchProviderKeys: async () => response(),
    });
    assert.equal(
      await authenticate({
        phase: "paused",
        request: request("paused", jwt),
        signal,
      }),
      null,
    );
  }
  for (const reviewedDeployments of [
    null,
    { paused: pins.paused },
    { paused: pins.paused, committed: pins.paused },
  ]) {
    const authenticate = createDormantVercelNotePeerVerifier({
      reviewedDeployments,
      clock: () => clockStart,
      fetchProviderKeys: async () =>
        assert.fail("unreviewed pin must not fetch"),
    });
    assert.equal(
      await authenticate({
        phase: "paused",
        request: request("paused", jwt),
        signal,
      }),
      null,
    );
  }
});
