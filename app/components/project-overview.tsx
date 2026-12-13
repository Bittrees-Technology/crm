"use client";
import { useState } from "react";
import type { CrmRecord } from "@/lib/model";
import type { ProjectSummary } from "@/lib/project-overview";
import { dueDay } from "@/lib/followups";
import { ResultList } from "./workspace-tools";

export function ProjectOverview({
  summary: s,
  members,
  limited,
  zone,
  open,
}: {
  members: { id: string; name: string }[];
  summary: ProjectSummary;
  limited: boolean;
  zone: string;
  open: (r: CrmRecord) => void;
}) {
  const owners = new Map(members.map((m) => [m.id, m.name]));
  const [selected, select] = useState("Unfinished");
  const states: Record<string, CrmRecord[]> = {
    Active: s.active,
    "Awaiting review": s.review,
    Blocked: s.blocked,
    Done: s.done,
    Cancelled: s.cancelled,
    ...(s.unknown.length ? { Unclassified: s.unknown } : {}),
  };
  const lists: Record<string, CrmRecord[]> = {
    "All tasks": s.tasks,
    Unfinished: s.pending,
    Overdue: s.overdue,
    ...states,
    People: s.people,
    Organizations: s.organizations,
    Opportunities: s.opportunities,
    Notes: s.notes,
    "AI tasks": s.ai,
    "AI drafts": s.drafts,
    Research: s.research,
    "Validation accepted": s.decisions,
  };
  const [more, setMore] = useState(false);
  const items = lists[selected] || [];
  const count = (label: string) => (
    <button
      type="button"
      key={label}
      aria-pressed={selected === label}
      onClick={() => {
        select(label);
        setMore(false);
      }}
    >
      {label} <strong>{lists[label].length}</strong>
    </button>
  );
  const total = s.tasks.length - s.cancelled.length;
  return (
    <section className="project-overview" aria-label="Project overview">
      <h3>Project overview</h3>
      <p className="small">
        {limited ? "Limited access · " : ""}Visible project records and linked
        contacts · {zone}
      </p>
      <div className="progress-title">
        <strong>
          {total
            ? s.done.length + " of " + total + " tasks done"
            : "No current tasks"}
        </strong>
        {s.cancelled.length > 0 && (
          <small>Cancelled tasks excluded from progress</small>
        )}
      </div>
      {total > 0 && (
        <progress
          value={s.done.length}
          max={total}
          aria-label="Task completion"
        />
      )}
      {s.next && (
        <button
          type="button"
          className="text-button next-task"
          onClick={() => open(s.next!)}
        >
          Next due · {dueDay(s.next.data, zone)} · {s.next.data.name}
        </button>
      )}
      <div className="project-tabs">
        {["Unfinished", "Overdue", "Awaiting review", "Blocked", "Unclassified"]
          .filter((key) => key === "Unfinished" || lists[key]?.length)
          .map(count)}
      </div>
      <label className="project-switch">
        Browse project
        <select
          value={selected}
          onChange={(e) => {
            select(e.target.value);
            setMore(false);
          }}
        >
          {Object.entries(lists).map(([label, rows]) => (
            <option key={label} value={label}>
              {label} · {rows.length}
            </option>
          ))}
        </select>
      </label>
      <div className="project-tabs related-tabs">
        {[
          "People",
          "Organizations",
          "Opportunities",
          "Notes",
          "Research",
          "AI tasks",
          "AI drafts",
          "Validation accepted",
        ]
          .filter((key) => lists[key].length)
          .map(count)}
      </div>
      <h4 aria-live="polite">
        {selected} · {items.length}
      </h4>
      {(selected === "AI drafts" || selected === "AI tasks") && (
        <p className="small">
          CRM draft and task status only. Independent approval requires a
          verified decision.
        </p>
      )}
      {selected === "Validation accepted" && (
        <p className="small">
          Governed tasks marked done with an accepted review in CRM. Delivery is
          tracked separately.
        </p>
      )}
      <ResultList
        owners={owners}
        rows={more ? items : items.slice(0, 5)}
        open={open}
        zone={zone}
      />
      {items.length > 5 && (
        <button
          type="button"
          className="text-button"
          onClick={() => setMore(!more)}
        >
          {more ? "Show fewer" : "Show all " + items.length}
        </button>
      )}
      <h4>Recent updates</h4>
      {s.activity.slice(0, 5).map((r) => (
        <div key={r.id} className="project-update">
          {r.kind === "projects" ? (
            <span>Project details</span>
          ) : (
            <button
              type="button"
              className="text-button"
              onClick={() => open(r)}
            >
              {r.data.name}
            </button>
          )}
          <time dateTime={r.updated_at}>
            {new Date(r.updated_at).toLocaleDateString(undefined, {
              timeZone: zone,
            })}
          </time>
        </div>
      ))}
    </section>
  );
}
