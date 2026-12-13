import type { RecordData } from "./model";

type State = { status?: string; workId?: string };
export function readOnlyTask(d: State) {
  return !!d.workId || !["Open", "Done"].includes(d.status ?? "");
}
export function taskGroup(d: State) {
  switch (d.status) {
    case "Open":
    case "open":
    case "assigned":
    case "in_progress":
      return "active";
    case "needs_review":
      return "review";
    case "blocked":
      return "blocked";
    case "done":
    case "Done":
      return "done";
    case "cancelled":
      return "cancelled";
    default:
      return "unknown";
  }
}
export function outstanding(d: State) {
  return ["active", "review", "blocked"].includes(taskGroup(d));
}
export function statusLabel(status: string) {
  return status
    ? status[0].toUpperCase() + status.slice(1).replaceAll("_", " ")
    : "Unclassified";
}
export function nextStep(d: RecordData) {
  switch (taskGroup(d)) {
    case "done":
      return d.reviewState === "accepted"
        ? "Validation accepted"
        : "Closed · no acceptance shown";
    case "cancelled":
      return "Cancelled";
    case "blocked":
      return "Resolve blockers in the source workflow";
    case "review":
      return d.reviewState === "rejected"
        ? "Changes requested"
        : "Awaiting independent review";
    case "active":
      return "Managed in the source workflow";
    default:
      return "Check status in the source workflow";
  }
}
