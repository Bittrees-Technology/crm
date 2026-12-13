import type { CrmRecord } from "./model";
import { taskGroup, outstanding } from "./work-display";
import { dueDay } from "./followups";
import { byDue } from "./workspace-view";

// Input is the current access-filtered snapshot. Never infer a hidden link via name or owner.
export function projectIndex(records: CrmRecord[], day: string, zone: string) {
  const grouped = new Map<string, CrmRecord[]>();
  for (const r of records) {
    if (r.archived_at || !r.data.projectId || r.kind === "projects") continue;
    const items = grouped.get(r.data.projectId) ?? [];
    items.push(r);
    grouped.set(r.data.projectId, items);
  }
  const visible = new Map(
    records.filter((r) => !r.archived_at).map((r) => [r.id, r]),
  );
  const result = new Map<string, ReturnType<typeof summarize>>();
  for (const r of records)
    if (r.kind === "projects" && !r.archived_at)
      result.set(
        r.id,
        summarize(r, grouped.get(r.id) ?? [], day, zone, visible),
      );
  return result;
}
function summarize(
  project: CrmRecord,
  links: CrmRecord[],
  day: string,
  zone: string,
  visible: Map<string, CrmRecord>,
) {
  const tasks = links.filter((r) => r.kind === "tasks").sort(byDue(zone));
  const group = (key: ReturnType<typeof taskGroup>) =>
    tasks.filter((t) => taskGroup(t.data) === key);
  const pending = tasks.filter((t) => outstanding(t.data));
  const dated = pending.filter((t) => dueDay(t.data, zone));
  const overdue = dated.filter((t) => dueDay(t.data, zone) < day);
  const activity = [project, ...links].sort(
    (a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at),
  );
  // Include visible people and organizations referenced by a project record or its work.
  const contacts = new Set<CrmRecord>();
  for (const r of activity) {
    if (r.kind === "people" || r.kind === "organizations") contacts.add(r);
    for (const id of [r.data.personId, r.data.organizationId]) {
      const contact = visible.get(id);
      if (
        contact &&
        (contact.kind === "people" || contact.kind === "organizations")
      )
        contacts.add(contact);
    }
  }
  const research = [...contacts].filter(
    (r) =>
      r.data.investorFit ||
      r.data.investorVerification ||
      r.data.organizationStanding ||
      r.data.publicContacts?.length,
  );
  const decisions = tasks.filter(
    (r) =>
      r.data.workId &&
      r.data.status === "done" &&
      r.data.reviewState === "accepted",
  );
  const notes = activity.filter((r) => r.kind === "notes");
  const draftSource = (r: CrmRecord) =>
    r.kind === "notes" &&
    /^Local AI task [0-9a-f-]{36}$/i.test(r.data.source || "");
  const drafts = notes.filter(draftSource);
  const ai = tasks.filter((r) =>
    ["AI draft", "AI review"].includes(r.data.category),
  );
  const done = group("done"),
    cancelled = group("cancelled");
  return {
    tasks,
    pending,
    overdue,
    active: group("active"),
    review: group("review"),
    blocked: group("blocked"),
    done,
    cancelled,
    unknown: group("unknown"),
    next: dated.find((r) => dueDay(r.data, zone) >= day),
    activity,
    notes,
    drafts,
    ai,
    research,
    decisions,
    people: [...contacts].filter((r) => r.kind === "people"),
    organizations: [...contacts].filter((r) => r.kind === "organizations"),
    opportunities: links.filter((r) => r.kind === "opportunities"),
  };
}
export type ProjectSummary = ReturnType<typeof summarize>;
