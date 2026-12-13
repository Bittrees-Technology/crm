import { dueDay } from "./followups";
import { outstanding, statusLabel, taskGroup } from "./work-display";
import type { CrmRecord, RecordData } from "./model";
import { referenceFields } from "./access-graph";
import { z } from "zod";

export const listOptions = z.strictObject({
  owner: z
    .union([z.uuid(), z.literal(""), z.literal("unassigned")])
    .default(""),
  project: z.union([z.uuid(), z.literal(""), z.literal("none")]).default(""),
  status: z
    .enum([
      "",
      "outstanding",
      "open",
      "assigned",
      "in_progress",
      "blocked",
      "needs_review",
      "done",
      "cancelled",
      "unknown",
    ])
    .default(""),
  priority: z.enum(["", "urgent", "high", "normal", "low"]).default(""),
  when: z.enum(["", "overdue", "today", "upcoming", "undated"]).default(""),
  order: z.enum(["", "due", "name", "priority", "oldest"]).default(""),
  stage: z
    .enum([
      "",
      "Introduction",
      "Qualified",
      "Discovery",
      "Proposal",
      "Won",
      "Lost",
    ])
    .default(""),
});
export type ListOptions = z.infer<typeof listOptions>;
export const defaults = listOptions.parse({});
export const isLive = (r: CrmRecord) =>
  r.kind === "tasks"
    ? outstanding(r.data)
    : r.kind === "opportunities" && !["Won", "Lost"].includes(r.data.stage);
export function visibleText(
  r: CrmRecord,
  names: Map<string, string>,
  owners: Map<string, string>,
) {
  const d = r.data;
  return [
    d.name,
    d.title,
    d.description,
    d.category,
    d.source,
    d.email,
    d.website,
    d.wallet,
    owners.get(d.ownerId),
    ...referenceFields.map((key) => names.get(d[key])),
    ...(d.contactMethods || []).flatMap((m) => [m.label, m.value]),
    ...(d.publicContacts || []).map((c) => c.value),
    ...(["people", "organizations"].includes(r.kind)
      ? [d.communication, d.investorFit, d.investorVerification]
      : []),
    ...(r.kind === "tasks"
      ? [statusLabel(d.status), d.priority, d.reviewState, d.dueDate]
      : []),
    ...(r.kind === "opportunities"
      ? [d.stage, d.nextAction, d.currency, d.value, d.dueDate]
      : []),
  ]
    .filter((x) => x != null)
    .join(" ")
    .toLowerCase();
}
export function fits(
  r: CrmRecord,
  options: ListOptions,
  today: string,
  zone: string,
) {
  const d = r.data;
  if (
    options.owner &&
    d.ownerId !== (options.owner === "unassigned" ? "" : options.owner)
  )
    return false;
  if (
    options.project &&
    d.projectId !== (options.project === "none" ? "" : options.project)
  )
    return false;
  if (options.priority && d.priority !== options.priority) return false;
  if (options.stage && d.stage !== options.stage) return false;
  if (options.status) {
    if (options.status === "outstanding") {
      if (!outstanding(d)) return false;
    } else if (options.status === "unknown") {
      if (taskGroup(d) !== "unknown") return false;
    } else if (d.status?.toLowerCase() !== options.status) return false;
  }
  if (options.when) {
    const date = dueDay(d, zone);
    if (!isLive(r)) return false;
    switch (options.when) {
      case "undated":
        return !date;
      case "overdue":
        return !!date && date < today;
      case "today":
        return date === today;
      case "upcoming":
        return date > today;
    }
  }
  return true;
}
export function byDue(zone: string) {
  return (a: CrmRecord, b: CrmRecord) =>
    (dueDay(a.data, zone) || "9999-99-99").localeCompare(
      dueDay(b.data, zone) || "9999-99-99",
    ) || a.data.name.localeCompare(b.data.name);
}
export function sortRows(
  rows: CrmRecord[],
  order: ListOptions["order"],
  zone: string,
) {
  const rank = (d: RecordData) =>
    d.priority ? ["urgent", "high", "normal", "low"].indexOf(d.priority) : 4;
  if (order === "due") return rows.sort(byDue(zone));
  if (order === "priority")
    return rows.sort((a, b) => rank(a.data) - rank(b.data));
  if (order === "oldest")
    return rows.sort((a, b) => a.updated_at.localeCompare(b.updated_at));
  if (order === "name")
    return rows.sort((a, b) => a.data.name.localeCompare(b.data.name));
  return rows;
}
export function initialLinks(r: CrmRecord): Partial<RecordData> {
  const keys = {
    people: "personId",
    organizations: "organizationId",
    projects: "projectId",
    opportunities: "opportunityId",
  } as const;
  if (r.archived_at || r.kind === "tasks" || r.kind === "notes") return {};
  return {
    ...(r.data.projectId ? { projectId: r.data.projectId } : {}),
    [keys[r.kind]]: r.id,
  };
}
