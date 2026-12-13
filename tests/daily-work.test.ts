import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { recordSchema, type CrmRecord, type Kind } from "../lib/model";
import { taskGroup, readOnlyTask, outstanding } from "../lib/work-display";
import { matchesFollowup, dueDay } from "../lib/followups";
import { defaultDigestOptions } from "../lib/digest-options";
import {
  visibleText,
  initialLinks,
  defaults,
  fits,
  sortRows,
  isLive,
} from "../lib/workspace-view";
import { projectIndex } from "../lib/project-overview";
import { RecordProfile } from "../app/components/record-profile";
const ownerId = randomUUID(),
  projectId = randomUUID(),
  day = "2026-12-13";
function record(kind: Kind, name: string, extra = {}): CrmRecord {
  return {
    kind,
    id: randomUUID(),
    data: recordSchema.parse({
      name,
      ownerId,
      projectId,
      dueDate: day,
      ...extra,
    }),
    version: 1,
    created_at: day,
    updated_at: day,
  };
}
test("all task states agree on outstanding work and governed controls", () => {
  for (const status of [
    "open",
    "assigned",
    "in_progress",
    "blocked",
    "needs_review",
    "cancelled",
    "done",
    "Open",
    "Done",
  ]) {
    const legacy = status === "Open" || status === "Done";
    const r = record("tasks", "sample", {
      status,
      ...(!legacy ? { workId: randomUUID() } : {}),
    });
    const live = !["cancelled", "done", "Done"].includes(status);
    assert.equal(outstanding(r.data), live);
    assert.equal(matchesFollowup(r, ownerId, day, defaultDigestOptions), live);
    assert.equal(isLive(r), live);
    assert.equal(readOnlyTask(r.data), !legacy);
    assert.equal(fits(r, { ...defaults, when: "today" }, day, "UTC"), live);
  }
  assert(readOnlyTask({ status: "Open", workId: randomUUID() }));
  assert.equal(taskGroup({ status: "Other" }), "unknown");
});
test("governed deadlines take precedence in the selected timezone", () => {
  const r = record("tasks", "review", {
    status: "needs_review",
    dueAt: "2026-12-14T01:00:00Z",
    dueDate: "2026-12-01",
  });
  assert.equal(dueDay(r.data, "America/Los_Angeles"), day);
  assert.equal(dueDay(r.data, "UTC"), "2026-12-14");
  assert(
    !matchesFollowup(r, ownerId, day, {
      ...defaultDigestOptions,
      daysAhead: 0,
    }),
  );
  assert(
    matchesFollowup(r, ownerId, day, {
      ...defaultDigestOptions,
      daysAhead: 0,
      timeZone: "America/Los_Angeles",
    }),
  );
});
test("visible search includes linked labels and excludes keys and hidden identities", () => {
  const person = record("people", "Jo", { organizationId: randomUUID() });
  const names = new Map([[person.data.organizationId, "Riverbend Press"]]);
  assert(visibleText(person, names, new Map()).includes("riverbend press"));
  const text = visibleText(person, new Map(), new Map());
  for (const key of [
    "riverbend",
    person.data.organizationId,
    "organizationid",
    ownerId,
    "introduction",
  ])
    assert(!text.includes(key));
  assert.deepEqual(initialLinks(person), { personId: person.id, projectId });
});
test("combined owner, priority, project, date, and state intersect with visible records", () => {
  const t = record("tasks", "check", { status: "blocked", priority: "high" });
  const f = {
    ...defaults,
    owner: ownerId,
    priority: "high",
    status: "blocked",
    when: "today",
    project: projectId,
  } as const;
  assert(fits(t, f, day, "UTC"));
  for (const wrong of [
    { owner: randomUUID() },
    { status: "needs_review" as const },
    { priority: "low" as const },
    { when: "overdue" as const },
    { project: randomUUID() },
  ])
    assert(!fits(t, { ...f, ...wrong }, day, "UTC"));
  const empty = record("tasks", "empty", { dueDate: "" });
  assert.equal(sortRows([empty, t], "due", "UTC")[0], t);
});
test("restricted email, public contacts and phone are readable without shortcuts", () => {
  const r = record("people", "Pat", {
    communication: "Do not contact",
    email: "pat@example.org",
    contactMethods: [
      { type: "phone", label: "mobile", value: "+351555123456" },
    ],
    publicContacts: [
      {
        kind: "email",
        value: "other@example.org",
        sourceURL: "https://example.org/team",
        retrievedAt: "2026-12-01T10:00:00Z",
        evidence: "As shown on profile",
        status: "Public source; delivery unverified",
      },
    ],
  });
  const markup = renderToStaticMarkup(
    createElement(RecordProfile, { record: r, records: [r], members: [] }),
  );
  assert(!/mailto:|tel:/.test(markup));
  for (const label of [
    "Do not contact",
    "pat@example.org",
    "other@example.org",
    "+351555123456",
  ])
    assert(markup.includes(label));
});
test("overview reconciles visible statuses and separates draft notes from decisions", () => {
  const project = {
    ...record("projects", "Project", { projectId: "" }),
    id: projectId,
  };
  const rows = [
    "Open",
    "Done",
    "needs_review",
    "cancelled",
    "blocked",
    "assigned",
  ].map((status, i) =>
    record("tasks", status, {
      status,
      dueDate: i ? "2026-12-14" : "2026-12-12",
    }),
  );
  const note = record("notes", "Draft", {
    source: "Local AI task " + rows[0].id,
  });
  const unrelated = record("tasks", "unrelated", { projectId: randomUUID() });
  const archived = { ...rows[0], id: randomUUID(), archived_at: day };
  const s = projectIndex(
    [project, ...rows, note, archived, unrelated],
    day,
    "UTC",
  ).get(projectId)!;
  assert.equal(s.tasks.length, 6);
  assert.equal(s.pending.length, 4);
  assert.deepEqual(s.overdue, [rows[0]]);
  assert.deepEqual(s.review, [rows[2]]);
  assert.deepEqual(s.drafts, [note]);
  assert.deepEqual(s.done, [rows[1]]);
  assert.equal(s.next?.data.dueDate, "2026-12-14");
  assert.equal(s.unknown.length, 0);
  assert.equal(s.activity.length, 8);
});
test("participant links deduplicate, require visibility and distinguish review from closing", () => {
  const project = {
    ...record("projects", "Project", { projectId: "" }),
    id: projectId,
  };
  const person = record("people", "A", {
    projectId: "",
    investorFit: "Promising fit",
  });
  const draft = record("tasks", "Local draft", {
    personId: person.id,
    status: "Done",
    category: "AI draft",
  });
  const reviewed = record("tasks", "Approved", {
    personId: person.id,
    status: "done",
    workId: randomUUID(),
    reviewState: "accepted",
  });
  const rows = [project, draft, reviewed];
  const all = projectIndex([...rows, person], day, "UTC").get(projectId)!;
  assert.deepEqual(all.decisions, [reviewed]);
  assert.deepEqual(all.ai, [draft]);
  assert.deepEqual(all.people, [person]);
  assert.deepEqual(all.research, [person]);
  assert.equal(projectIndex(rows, day, "UTC").get(projectId)!.people.length, 0);
  assert.equal(
    projectIndex([...rows, { ...person, archived_at: day }], day, "UTC").get(
      projectId,
    )!.people.length,
    0,
  );
});
