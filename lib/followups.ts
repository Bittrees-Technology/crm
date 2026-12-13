import { outstanding } from "./work-display";
import type { DigestOptions } from "./digest-options";
// Sorting deadlines may format the same zone thousands of times.
let lastZone: { zone: string; formatter: Intl.DateTimeFormat } | undefined;
export function calendarDay(date: Date, timeZone: string) {
  if (!lastZone || lastZone.zone !== timeZone)
    lastZone = {
      zone: timeZone,
      formatter: new Intl.DateTimeFormat("en-CA", {
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }),
    };
  const parts = lastZone.formatter.formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)!.value;
  return `${get("year")}-${get("month")}-${get("day")}`;
}
export function dueDay(
  d: { dueAt?: string | null; dueDate?: string },
  zone: string,
) {
  if (d.dueAt) {
    const at = new Date(d.dueAt);
    if (Number.isFinite(at.valueOf())) return calendarDay(at, zone);
  }
  return d.dueDate || "";
}
export function matchesFollowup(
  r: { kind: string; data: any; archived_at?: string | null },
  user: string,
  day: string,
  options: DigestOptions,
) {
  const date = dueDay(r.data, options.timeZone);
  const end = new Date(day + "T12:00:00Z");
  end.setUTCDate(end.getUTCDate() + options.daysAhead);
  return (
    !r.archived_at &&
    options.kinds.includes(r.kind as "tasks" | "opportunities") &&
    !!date &&
    date <= end.toISOString().slice(0, 10) &&
    (options.includeOverdue || date >= day) &&
    (options.assignment === "all" || r.data.ownerId === user) &&
    (r.kind === "tasks"
      ? outstanding(r.data)
      : !["Won", "Lost"].includes(r.data.stage))
  );
}
