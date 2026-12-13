"use client";
import { useState } from "react";
import { type CrmRecord, type Kind, stages } from "@/lib/model";
import { type ListOptions } from "@/lib/workspace-view";
import { statusLabel } from "@/lib/work-display";
import { dueDay } from "@/lib/followups";

export function FilterFields({
  page,
  options,
  change,
  members,
  projects,
}: {
  page: string;
  options: ListOptions;
  change: (v: ListOptions) => void;
  members: { id: string; name: string }[];
  projects: CrmRecord[];
}) {
  const select = (key: keyof ListOptions, label: string, rows: string[][]) => (
    <label>
      {label}
      <select
        value={options[key]}
        onChange={(e) => change({ ...options, [key]: e.target.value })}
      >
        {rows.map(([id, text]) => (
          <option key={id} value={id}>
            {text}
          </option>
        ))}
        {options[key] && !rows.some(([id]) => id === options[key]) && (
          <option value={options[key]}>Unavailable</option>
        )}
      </select>
    </label>
  );
  return (
    <>
      {select("owner", "Owner", [
        ["", "All owners"],
        ["unassigned", "Unassigned"],
        ...members.map((m) => [m.id, m.name]),
      ])}
      {page !== "projects" &&
        select("project", "Project", [
          ["", "All projects"],
          ["none", "No project"],
          ...projects.map((r) => [r.id, r.data.name]),
        ])}
      {page === "tasks" && (
        <>
          {select("status", "Task status", [
            ["", "All statuses"],
            ["outstanding", "All unfinished"],
            ...[
              "open",
              "assigned",
              "in_progress",
              "blocked",
              "needs_review",
              "done",
              "cancelled",
              "unknown",
            ].map((v) => [v, statusLabel(v)]),
          ])}
          {select("priority", "Task priority", [
            ["", "All priorities"],
            ...["urgent", "high", "normal", "low"].map((v) => [
              v,
              statusLabel(v),
            ]),
          ])}
        </>
      )}
      {page === "opportunities" &&
        select("stage", "Opportunity stage", [
          ["", "All stages"],
          ...stages.map((stage) => [stage, stage]),
        ])}
      {["tasks", "opportunities"].includes(page) &&
        select("when", "Open work due", [
          ["", "Any date"],
          ["overdue", "Overdue"],
          ["today", "Today"],
          ["upcoming", "Upcoming"],
          ["undated", "No date"],
        ])}
      {!["people", "organizations"].includes(page) &&
        select("order", "Sort by", [
          ["", "Recently updated"],
          ["oldest", "Oldest update"],
          ["name", "Name"],
          ...(["tasks", "opportunities"].includes(page)
            ? [["due", "Due date"]]
            : []),
          ...(page === "tasks" ? [["priority", "Priority"]] : []),
        ])}
    </>
  );
}

export function RecordPicker({
  rows,
  value,
  label,
  change,
  organization,
}: {
  rows: CrmRecord[];
  value: string;
  label: string;
  change: (id: string) => void;
  organization: (id: string) => string | undefined;
}) {
  const [query, setQuery] = useState("");
  const describe = (r: CrmRecord) =>
    [
      r.data.name,
      r.data.title,
      organization(r.data.organizationId),
      r.archived_at ? "(archived)" : "",
    ]
      .filter(Boolean)
      .join(" · ");
  const matching = rows.filter((r) =>
    describe(r).toLowerCase().includes(query.trim().toLowerCase()),
  );
  const selected = rows.find((r) => r.id === value);
  const choices = matching.slice(0, 100);
  if (selected && !choices.includes(selected)) choices.unshift(selected);
  return (
    <div className="picker">
      {rows.length > 20 && (
        <input
          type="search"
          aria-label={"Find " + label.toLowerCase()}
          placeholder={"Find " + label.toLowerCase() + "…"}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") e.preventDefault();
          }}
        />
      )}
      <label>
        {label}
        <select
          aria-label={label}
          value={value}
          onChange={(e) => {
            change(e.target.value);
            setQuery("");
          }}
        >
          <option value="">Select…</option>
          {value && !selected && (
            <option disabled value={value}>
              Unavailable
            </option>
          )}
          {choices.map((r) => (
            <option value={r.id} key={r.id}>
              {describe(r)}
            </option>
          ))}
        </select>
      </label>
      {matching.length > 100 && (
        <small>Showing the first 100 matches. Type to narrow the list.</small>
      )}
      {!matching.length && query && <small role="status">No matches</small>}
    </div>
  );
}

export function ProfileActions({
  record,
  workspace,
  create,
}: {
  record: CrmRecord;
  workspace: string;
  create?: (kind: "notes" | "tasks") => void;
}) {
  const [message, setMessage] = useState("");
  const url = new URL("/", window.location.origin);
  url.searchParams.set("workspace", workspace);
  url.searchParams.set("view", record.kind);
  url.searchParams.set("record", record.id);
  return (
    <div className="profile-actions">
      {create && (
        <>
          <button
            type="button"
            className="button"
            onClick={() => create("notes")}
          >
            Add note
          </button>
          <button
            type="button"
            className="button"
            onClick={() => create("tasks")}
          >
            Schedule follow-up
          </button>
        </>
      )}
      <button
        type="button"
        className="button subtle"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(url.href);
            setMessage("Link copied. Access is unchanged.");
          } catch {
            setMessage("manual");
          }
        }}
      >
        Copy link
      </button>
      {message === "manual" ? (
        <input
          aria-label="Record link"
          readOnly
          value={url.href}
          onFocus={(e) => e.target.select()}
        />
      ) : (
        <small role="status">{message}</small>
      )}
    </div>
  );
}

export function ResultList({
  rows,
  open,
  zone,
  owners,
}: {
  owners?: Map<string, string>;
  rows: CrmRecord[];
  open: (r: CrmRecord) => void;
  zone: string;
}) {
  const kind: Record<Kind, string> = {
    people: "Person",
    organizations: "Organization",
    tasks: "Task",
    notes: "Note",
    projects: "Project",
    opportunities: "Opportunity",
  };
  return (
    <div className="result-list">
      {!rows.length && <p>No matching records.</p>}
      {rows.map((r) => (
        <button type="button" key={r.id} onClick={() => open(r)}>
          <strong>{r.data.name}</strong>
          <small>
            {[
              kind[r.kind],
              r.kind === "tasks"
                ? statusLabel(r.data.status)
                : r.kind === "opportunities"
                  ? r.data.nextAction
                  : r.data.title,
              r.data.investorFit,
              r.data.investorVerification,
              r.data.communication === "Do not contact" ? "Do not contact" : "",
              owners?.get(r.data.ownerId),
              dueDay(r.data, zone),
            ]
              .filter(Boolean)
              .join(" · ")}
          </small>
        </button>
      ))}
    </div>
  );
}
