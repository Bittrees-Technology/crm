export const statusLabels = {
  private: "Private draft",
  awaiting_review: "Awaiting owner review",
  reviewed: "Reviewed",
  withdrawn: "Submission closed",
  expired: "Review expired",
  unavailable: "Destination removed",
};

export type ListSummary = {
  id: string;
  name: string;
  count: number;
  updated_at: string;
  shared_search_id: string | null;
  status: keyof typeof statusLabels;
};

export const pageSize = 12;

export function listSuffixes(lists: ListSummary[]) {
  // Use the entire collection so filtering never changes a duplicate's label.
  const names = new Map<string, number>();
  const suffixes = new Map<string, number>();
  for (const { id, name } of lists) {
    names.set(name, (names.get(name) ?? 0) + 1);
    const suffix = id.slice(-8);
    suffixes.set(suffix, (suffixes.get(suffix) ?? 0) + 1);
  }
  const labels = new Map<string, string>();
  for (const { id, name } of lists) {
    if (names.get(name) === 1) continue;
    const suffix = id.slice(-8);
    labels.set(id, suffixes.get(suffix) === 1 ? suffix : id);
  }
  return labels;
}

export function pickLists(
  lists: ListSummary[],
  {
    query,
    status,
    sort,
    limit,
  }: {
    query: string;
    status: string;
    sort: string;
    limit: number;
  },
) {
  const needle = query.trim().toLowerCase();
  const matches = lists.filter(
    (list) =>
      list.name.toLowerCase().includes(needle) &&
      (status === "all" ||
        (status === "shared"
          ? !!list.shared_search_id
          : list.status === status)),
  );
  matches.sort((a, b) => {
    const primary =
      sort === "name"
        ? a.name.localeCompare(b.name, "en", {
            sensitivity: "base",
            numeric: true,
          })
        : sort === "count"
          ? b.count - a.count
          : 0;
    return (
      primary ||
      Date.parse(b.updated_at) - Date.parse(a.updated_at) ||
      a.id.localeCompare(b.id)
    );
  });
  return { visible: matches.slice(0, limit), total: matches.length };
}
