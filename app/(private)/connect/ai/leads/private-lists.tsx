"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import type { DraftEntry } from "@/lib/lead-drafts";
import DatasetPanel from "./dataset-panel";
import { api, readDraft } from "./lead-api";
import {
  type ListSummary,
  listSuffixes,
  pageSize,
  pickLists,
  statusLabels,
} from "./private-list-picker";
type Draft = {
  id: string;
  name: string;
  version: number;
  entries: DraftEntry[];
  shared_search_id: string | null;
};
function entryCount(count: number) {
  return `${count.toLocaleString()} ${count === 1 ? "entry" : "entries"}`;
}

const initialPicker = {
  query: "",
  status: "all",
  sort: "recent",
  limit: pageSize,
};

function ListPicker({
  lists,
  suffixes,
  selected,
  disabled,
  onSelect,
}: {
  lists: ListSummary[];
  suffixes: Map<string, string>;
  selected?: string;
  disabled: boolean;
  onSelect: (id: string) => void;
}) {
  const [picker, setPicker] = useState(initialPicker);
  const { visible, total } = useMemo(
    () => pickLists(lists, picker),
    [lists, picker],
  );
  const drafts = lists.filter((l) => l.status === "private").length;
  function change(values: Partial<typeof picker>) {
    setPicker({ ...picker, ...values, limit: pageSize });
  }
  return (
    <>
      <p className="private-list-summary">
        {lists.length} {lists.length === 1 ? "list" : "lists"} ·{" "}
        {entryCount(lists.reduce((n, list) => n + list.count, 0))} · {drafts}{" "}
        {drafts === 1 ? "draft" : "drafts"} ·{" "}
        {lists.filter((l) => l.status === "reviewed").length} reviewed ·{" "}
        {lists.filter((l) => l.status === "expired").length} expired
      </p>
      <div className="private-list-filters">
        <label>
          Search by name
          <input
            type="search"
            value={picker.query}
            onChange={(e) => change({ query: e.target.value })}
          />
        </label>
        <label>
          Status
          <select
            value={picker.status}
            onChange={(e) => change({ status: e.target.value })}
          >
            <option value="all">All</option>
            <option value="private">Private draft</option>
            <option value="reviewed">Reviewed</option>
            <option value="expired">Review expired</option>
            <option value="shared">Shared</option>
          </select>
        </label>
        <label>
          Sort
          <select
            value={picker.sort}
            onChange={(e) => change({ sort: e.target.value })}
          >
            <option value="recent">Recently updated</option>
            <option value="name">Name</option>
            <option value="count">Entry count</option>
          </select>
        </label>
      </div>
      <p aria-live="polite">
        {total
          ? `Showing ${visible.length} of ${total}`
          : "No lists match these filters"}
      </p>
      {!total ? (
        <button className="button" onClick={() => setPicker(initialPicker)}>
          Clear filters
        </button>
      ) : (
        <div className="private-list-results">
          {visible.map((list) => (
            <button
              key={list.id}
              className="button private-list-row"
              disabled={disabled}
              aria-pressed={selected === list.id}
              aria-labelledby={`list-name-${list.id}`}
              aria-describedby={`list-info-${list.id}`}
              onClick={() => onSelect(list.id)}
            >
              <span id={`list-name-${list.id}`}>
                {list.name}
                {suffixes.has(list.id) && ` #${suffixes.get(list.id)}`}
              </span>
              <span id={`list-info-${list.id}`}>
                {entryCount(list.count)} · {statusLabels[list.status]}
              </span>
            </button>
          ))}
          {visible.length < total && (
            <button
              className="button"
              onClick={() =>
                setPicker({ ...picker, limit: picker.limit + pageSize })
              }
            >
              Show more
            </button>
          )}
        </div>
      )}
    </>
  );
}

export default function PrivateLists({ onShared }: { onShared: () => void }) {
  const [lists, setLists] = useState<ListSummary[]>([]),
    [draft, setDraft] = useState<Draft | null>(null),
    [entry, setEntry] = useState<DraftEntry | null>(null),
    [targets, setTargets] = useState<any[]>([]);
  const [workspace, setWorkspace] = useState(""),
    [project, setProject] = useState(""),
    [owner, setOwner] = useState(""),
    [busy, setBusy] = useState(true),
    [error, setError] = useState(""),
    [message, setMessage] = useState("");
  const target = targets.find((t) => t.id === workspace);
  const suffixes = useMemo(() => listSuffixes(lists), [lists]);
  const section = useRef<HTMLElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  function showDetail() {
    heading.current?.focus({ preventScroll: true });
    heading.current?.scrollIntoView({ block: "start" });
  }
  useEffect(showDetail, [draft?.id]);
  async function load() {
    const nextLists: ListSummary[] = await api("leads/drafts");
    setLists(nextLists);
    return nextLists;
  }
  async function act(fn: () => Promise<void>) {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await fn();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    void act(async () => {
      const nextLists = await load();
      const selected = new URLSearchParams(location.search).get("dataset");
      if (selected && nextLists.some((list) => list.id === selected))
        await open(selected);
    });
  }, []);
  async function open(id: string) {
    const [d, t] = await Promise.all([
      readDraft(id),
      api("leads/share-targets"),
    ]);
    setEntry(null);
    setWorkspace("");
    setProject("");
    setOwner("");
    setDraft(d);
    setTargets(t);
  }
  function canLeave() {
    return (
      !draft ||
      draft.name === lists.find((l) => l.id === draft.id)?.name ||
      confirm("Leave without saving the list name?")
    );
  }
  function backToLists() {
    if (!canLeave()) return;
    const destination =
      section.current?.querySelector<HTMLButtonElement>(
        '.private-list-row[aria-pressed="true"]',
      ) ??
      section.current?.querySelector<HTMLInputElement>('input[type="search"]');
    setDraft(null);
    destination?.focus({ preventScroll: true });
    destination?.scrollIntoView({ block: "center" });
  }
  async function save(d: Draft) {
    const baseline =
      draft?.id === d.id ? new Map(draft.entries.map((e) => [e.id, e])) : null;
    const result = await api("leads/draft", {
      id: d.id,
      name: d.name,
      ...(baseline
        ? {
            changes: d.entries.filter(
              (e) => JSON.stringify(e) !== JSON.stringify(baseline.get(e.id)),
            ),
            removeIds: draft!.entries
              .filter((e) => !d.entries.some((x) => x.id === e.id))
              .map((e) => e.id),
          }
        : { entries: d.entries }),
      version: d.version,
    });
    const updated = { ...d, version: result.version };
    setDraft(updated);
    await load();
    return updated;
  }
  function add(kind: "people" | "organizations" | "projects") {
    setEntry({
      id: crypto.randomUUID(),
      kind,
      name: "",
      category: kind === "projects" ? "" : "Investor",
      source: "",
      email: "",
      title: "",
      website: "",
      description: "",
      organizationId: "",
    });
  }
  return (
    <section ref={section} className="integration-card">
      <h2>My private research lists</h2>
      <p>
        Add people, organizations and projects yourself, without an AI
        connection or assignment. Lists are private to your account until you
        share a fixed copy with an owner for approval. Nothing is published
        automatically.
      </p>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {!draft && message && <p role="status">{message}</p>}
      {!busy && !error && !lists.length && <p>No private research lists yet</p>}
      <div className="private-list-actions">
        <button
          className="button primary"
          disabled={busy || !!entry}
          onClick={() =>
            void act(async () => {
              if (
                draft &&
                !confirm("Open a new list? Save any list-name changes first.")
              )
                return;
              const d = {
                id: crypto.randomUUID(),
                name: "Untitled investor list",
                entries: [],
                version: 0,
                shared_search_id: null,
              };
              await save(d);
              await open(d.id);
            })
          }
        >
          New private list
        </button>
        <button
          className="button"
          disabled={busy}
          onClick={() =>
            void act(async () => {
              if (
                draft &&
                (entry ||
                  draft.name !== lists.find((l) => l.id === draft.id)?.name) &&
                !confirm("Reload saved data and discard unsaved changes?")
              )
                return;
              if (draft) await open(draft.id);
              await load();
              setMessage("Private lists refreshed.");
            })
          }
        >
          Refresh private lists
        </button>
      </div>
      {lists.length > 0 && (
        <ListPicker
          lists={lists}
          suffixes={suffixes}
          selected={draft?.id}
          disabled={busy || !!entry}
          onSelect={(id) => {
            if (id === draft?.id) return showDetail();
            if (canLeave()) void act(() => open(id));
          }}
        />
      )}
      {draft && (
        <div>
          <h3 ref={heading} tabIndex={-1} className="private-list-heading">
            {draft.name || lists.find((l) => l.id === draft.id)?.name}
            {suffixes.has(draft.id) && ` #${suffixes.get(draft.id)}`} ·{" "}
            {entryCount(draft.entries.length)}
          </h3>
          {message && <p role="status">{message}</p>}
          <DatasetPanel
            key={draft.id}
            draft={draft}
            targets={targets}
            reload={async () => {
              await open(draft.id);
              await load();
              onShared();
            }}
          />
          <h3>
            {draft.shared_search_id ? "Submitted list" : "Edit private list"}
          </h3>
          <fieldset disabled={busy || !!draft.shared_search_id}>
            <legend>List details</legend>
            <label>
              List name
              <input
                maxLength={200}
                value={draft.name}
                onChange={(e) => setDraft({ ...draft, name: e.target.value })}
              />
            </label>
            <button
              className="button"
              disabled={!draft.name.trim()}
              onClick={() =>
                void act(async () => {
                  await save(draft);
                  setMessage("Private list saved.");
                })
              }
            >
              Save list name
            </button>{" "}
            <button
              className="button"
              disabled={!!entry}
              onClick={() => add("people")}
            >
              Add person to list
            </button>{" "}
            <button
              className="button"
              disabled={!!entry}
              onClick={() => add("organizations")}
            >
              Add organization to list
            </button>
            <button
              className="button"
              disabled={!!entry}
              onClick={() => add("projects")}
            >
              Add project to list
            </button>
            <p>
              {draft.entries.length.toLocaleString()} entries. Save each entry
              before sharing.
            </p>
          </fieldset>
          {entry && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void act(async () => {
                  await save({
                    ...draft,
                    entries: [
                      ...draft.entries.filter((x) => x.id !== entry.id),
                      entry,
                    ],
                  });
                  setEntry(null);
                  setMessage("Entry saved privately.");
                });
              }}
            >
              <fieldset disabled={busy}>
                <legend>
                  {entry.kind === "people"
                    ? "Person"
                    : entry.kind === "projects"
                      ? "Project"
                      : "Organization"}
                </legend>
                <label>
                  Name
                  <input
                    required
                    maxLength={200}
                    value={entry.name}
                    onChange={(e) =>
                      setEntry({ ...entry, name: e.target.value })
                    }
                  />
                </label>
                <label>
                  Category
                  <input
                    list="research-categories"
                    maxLength={200}
                    value={entry.category}
                    onChange={(e) =>
                      setEntry({ ...entry, category: e.target.value })
                    }
                  />
                </label>
                <label>
                  Source / reference
                  <input
                    maxLength={200}
                    value={entry.source || ""}
                    onChange={(e) =>
                      setEntry({ ...entry, source: e.target.value })
                    }
                  />
                </label>
                <datalist id="research-categories">
                  {[
                    "Angel",
                    "Venture capital",
                    "Family office",
                    "Corporate investor",
                    "Accelerator",
                    "Investor",
                  ].map((c) => (
                    <option key={c}>{c}</option>
                  ))}
                </datalist>
                <label>
                  Website or public profile (optional)
                  <input
                    type="url"
                    placeholder="https://"
                    value={entry.website}
                    onChange={(e) =>
                      setEntry({ ...entry, website: e.target.value })
                    }
                  />
                </label>
                {entry.kind === "people" && (
                  <>
                    <label>
                      Professional email (optional)
                      <input
                        type="email"
                        value={entry.email}
                        onChange={(e) =>
                          setEntry({ ...entry, email: e.target.value })
                        }
                      />
                    </label>
                    <label>
                      Role or title
                      <input
                        maxLength={200}
                        value={entry.title}
                        onChange={(e) =>
                          setEntry({ ...entry, title: e.target.value })
                        }
                      />
                    </label>
                    <label>
                      Related organization
                      <select
                        aria-label="Related organization"
                        value={entry.organizationId}
                        onChange={(e) =>
                          setEntry({ ...entry, organizationId: e.target.value })
                        }
                      >
                        <option value="">Independent / none</option>
                        {draft.entries
                          .filter((x) => x.kind === "organizations")
                          .map((o) => (
                            <option key={o.id} value={o.id}>
                              {o.name}
                            </option>
                          ))}
                      </select>
                    </label>
                  </>
                )}
                <label>
                  Research notes
                  <textarea
                    maxLength={500}
                    value={entry.description}
                    onChange={(e) =>
                      setEntry({ ...entry, description: e.target.value })
                    }
                  />
                </label>
                <button className="button primary" type="submit">
                  Save entry privately
                </button>{" "}
                <button
                  className="button"
                  type="button"
                  onClick={() => {
                    if (confirm("Discard these entry changes?")) setEntry(null);
                  }}
                >
                  Cancel entry
                </button>
              </fieldset>
            </form>
          )}
          {draft.entries.map((e) => (
            <article className="integration-card" key={e.id}>
              <h4>{e.name}</h4>
              <p>
                {e.kind === "people"
                  ? "Person"
                  : e.kind === "projects"
                    ? "Project"
                    : "Organization"}{" "}
                · {e.category}
                {e.organizationId
                  ? " · " +
                    draft.entries.find((o) => o.id === e.organizationId)?.name
                  : ""}
              </p>
              {e.description && <p>{e.description}</p>}
              {!draft.shared_search_id && (
                <>
                  <button
                    className="button"
                    disabled={busy || !!entry}
                    onClick={() => setEntry({ ...e })}
                  >
                    Edit {e.name}
                  </button>{" "}
                  <button
                    className="button"
                    disabled={busy || !!entry}
                    onClick={() =>
                      void act(async () => {
                        if (
                          !confirm(
                            "Remove this entry? People linked to it will become independent.",
                          )
                        )
                          return;
                        await save({
                          ...draft,
                          entries: draft.entries
                            .filter((x) => x.id !== e.id)
                            .map((x) =>
                              x.organizationId === e.id
                                ? { ...x, organizationId: "" }
                                : x,
                            ),
                        });
                      })
                    }
                  >
                    Remove {e.name}
                  </button>
                </>
              )}
            </article>
          ))}
          {!draft.shared_search_id && (
            <fieldset disabled={busy || !!entry || !draft.entries.length}>
              <legend>Share when ready</legend>
              <p>
                Choose where this list belongs and who should approve it.
                Sharing freezes this list; the owner receives a review copy and
                has seven days to decide what to publish. New published records
                start visible to workspace owners only.
              </p>
              <label>
                Share with workspace
                <select
                  aria-label="Share with workspace"
                  value={workspace}
                  onChange={(e) => {
                    setWorkspace(e.target.value);
                    setProject("");
                    setOwner("");
                  }}
                >
                  <option value="">Choose workspace</option>
                  {targets.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Destination project
                <select
                  aria-label="Destination project"
                  value={project}
                  onChange={(e) => setProject(e.target.value)}
                >
                  <option value="">Choose accessible project</option>
                  {target?.projects.map((p: any) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Approving owner
                <select
                  aria-label="Approving owner"
                  value={owner}
                  onChange={(e) => setOwner(e.target.value)}
                >
                  <option value="">Choose owner</option>
                  {target?.owners.map((o: any) => (
                    <option key={o.id} value={o.id}>
                      {o.name}
                    </option>
                  ))}
                </select>
              </label>
              {!targets.length && (
                <p>
                  No accessible project yet. Ask the owner to share a project
                  with you. You can keep working privately meanwhile.
                </p>
              )}
              <button
                className="button primary"
                disabled={!workspace || !project || !owner}
                onClick={() =>
                  void act(async () => {
                    if (
                      !confirm(
                        `Share ${draft.entries.length} entries with ${target.owners.find((o: any) => o.id === owner)?.name} for approval? This freezes the list but does not publish records.`,
                      )
                    )
                      return;
                    const saved = await save(draft);
                    await api("leads/share-list", {
                      id: saved.id,
                      version: saved.version,
                      workspaceId: workspace,
                      projectId: project,
                      ownerId: owner,
                    });
                    await open(saved.id);
                    await load();
                    setMessage(
                      "List submitted. The selected owner can review it in Lead research.",
                    );
                    onShared();
                  })
                }
              >
                Share list for approval
              </button>
            </fieldset>
          )}
          {draft.shared_search_id && (
            <p>
              This fixed copy has been submitted. The owner reviews it in Lead
              research. Check Your searches for the current outcome. If the
              review expired or was closed, make an editable copy to submit
              again.
            </p>
          )}
          <button
            className="button"
            disabled={busy || !!entry}
            onClick={() =>
              void act(async () => {
                const copy = {
                  ...draft,
                  id: crypto.randomUUID(),
                  name: (draft.name + " copy").slice(0, 200),
                  version: 0,
                  shared_search_id: null,
                };
                await api("leads/draft", {
                  id: copy.id,
                  name: copy.name,
                  version: 0,
                  copyFrom: draft.id,
                  copyVersion: draft.version,
                });
                await open(copy.id);
                await load();
              })
            }
          >
            Make editable copy
          </button>{" "}
          <button
            className="button"
            disabled={busy || !!entry}
            onClick={backToLists}
          >
            Back to private lists
          </button>{" "}
          {
            <button
              className="button"
              disabled={busy}
              onClick={() =>
                void act(async () => {
                  if (
                    !confirm(
                      draft.shared_search_id
                        ? "Remove this list from your account? The submitted review copy remains with the owner."
                        : "Delete this private list and its entries?",
                    )
                  )
                    return;
                  await api(
                    "leads/draft",
                    { id: draft.id, version: draft.version },
                    "DELETE",
                  );
                  setDraft(null);
                  setEntry(null);
                  await load();
                })
              }
            >
              {draft.shared_search_id
                ? "Remove from my lists"
                : "Delete private list"}
            </button>
          }
        </div>
      )}
    </section>
  );
}
