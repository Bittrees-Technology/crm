import { test } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";
import { POST as paused } from "../app/api/private/workflow-note-consent/paused/route";
import { POST as committed } from "../app/api/private/workflow-note-consent/committed/route";
import { CRM_NOTE_INGRESS } from "../staging/workflow-note-issuer-private-ingress";

test("both actual private Next entries are inert even with all feature flags supplied", async (t) => {
  const flags = [
    "CRM_WORKFLOW_ASSIGNMENTS_ENABLED",
    "CRM_WORKFLOW_PRIVATE_NOTE_HOST_ENABLED",
    "CRM_WORKFLOW_NOTE_CONSENT_ENABLED",
    "CRM_WORKFLOW_POSTAPPROVAL_CONSENT_ENABLED",
  ];
  const before = Object.fromEntries(
    flags.map((flag) => [flag, process.env[flag]]),
  );
  t.after(() => {
    for (const flag of flags) {
      if (before[flag] === undefined) delete process.env[flag];
      else process.env[flag] = before[flag];
    }
  });
  for (const flag of flags) process.env[flag] = "1";
  t.mock.method(Pool.prototype, "connect", () =>
    assert.fail("Unexpected database connection"),
  );
  t.mock.method(Pool.prototype, "query", () =>
    assert.fail("Unexpected database query"),
  );
  t.mock.method(globalThis, "fetch", () => assert.fail("Unexpected transport"));
  for (const [phase, handler] of [
    ["paused", paused],
    ["committed", committed],
  ] as const) {
    const request = new Request(
      "https://crm.bittrees.org" + CRM_NOTE_INGRESS[phase],
      {
        method: "POST",
        headers: {
          authorization: "Bearer " + "1".repeat(64),
          "x-bittrees-roles-decision": "candidate",
          "content-type": "application/json",
        },
        body: "{}",
      },
    );
    Object.defineProperty(request, "body", {
      get: () => assert.fail("Unexpected body read"),
    });
    const response = await handler(request);
    assert.equal(response.status, 404);
    assert.equal(response.headers.get("cache-control"), "no-store");
  }
});
