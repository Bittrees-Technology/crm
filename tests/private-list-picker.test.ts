import assert from "node:assert/strict";
import test from "node:test";
import {
  type ListSummary,
  listSuffixes,
  pageSize,
  pickLists,
} from "../app/(private)/connect/ai/leads/private-list-picker";

const portfolio = "Bittrees investor portfolio — 08 of 08";
const statuses = [
  "private",
  "reviewed",
  "expired",
  "awaiting_review",
  "withdrawn",
  "unavailable",
] as const;
const lists: ListSummary[] = Array.from({ length: 25 }, (_, i) => ({
  id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
  name: i === 0 ? "Local AI projects" : portfolio,
  count: 25 - i,
  updated_at: new Date(Date.UTC(2026, 10, i + 1)).toISOString(),
  shared_search_id: i % statuses.length ? `search-${i}` : null,
  status: statuses[i % statuses.length],
}));
const defaults = { query: "", status: "all", sort: "recent", limit: pageSize };

test("bounds a newest-first view without merging names or reordering the source", () => {
  const original = [...lists];
  const { visible, total } = pickLists(lists, defaults);
  assert.equal(total, 25);
  assert.deepEqual(visible, original.slice(-12).reverse());
  assert.equal(pickLists(lists, { ...defaults, limit: 24 }).visible.length, 24);
  assert.deepEqual(lists, original);
  const suffixes = listSuffixes(lists);
  assert.equal(suffixes.has(lists[0].id), false);
  assert.equal(new Set(suffixes.values()).size, 24);
  const collision = { ...lists[1], id: lists[1].id.replace(/^0/, "1") };
  assert.equal(
    listSuffixes([...lists, collision]).get(collision.id),
    collision.id,
  );
});

test("combines name and status before sorting and limiting", () => {
  const result = pickLists(lists, {
    query: "  INVESTOR ",
    status: "private",
    sort: "count",
    limit: 2,
  });
  assert.equal(result.total, 4);
  assert.deepEqual(result.visible, [lists[6], lists[12]]);
  assert.deepEqual(
    pickLists(lists, { ...defaults, query: "local ai" }).visible,
    [lists[0]],
  );
  assert.equal(
    pickLists(lists, { ...defaults, query: "local", status: "reviewed" }).total,
    0,
  );
  assert.equal(
    pickLists(lists, { ...defaults, sort: "name" }).visible[0],
    lists[24],
  );
  assert.equal(pickLists([], defaults).total, 0);
});

test("shared includes each submitted outcome while exact review filters stay separate", () => {
  const shared = pickLists(lists, {
    ...defaults,
    status: "shared",
    limit: lists.length,
  });
  assert.equal(shared.total, 20);
  assert.ok(shared.visible.every((l) => l.shared_search_id));
  for (const status of ["reviewed", "expired"]) {
    const result = pickLists(lists, { ...defaults, status });
    assert.equal(result.total, 4);
    assert.ok(result.visible.every((l) => l.status === status));
  }
});
