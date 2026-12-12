"use client";
import {
  WriteConsent,
  ExactReview,
  useExpired,
  type WritePermission,
} from "./writes";
import { useState, useEffect, useRef } from "react";
type Choice = { id: string; name: string; kind: string };
type Grant = {
  id: string;
  workspace_id: string;
  record_ids: string[];
  records: Choice[];
  created_at: string;
  write_permission: WritePermission | null;
  expires_at: string;
  revoked_at: string | null;
  last_used_at: string | null;
};
class RequestError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}
async function api(
  path: string,
  body?: unknown,
  method = body ? "POST" : "GET",
) {
  const response = await fetch("/api/" + path, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  const data = await response
    .json()
    .catch(() => ({ error: "CRM is temporarily unavailable." }));
  if (!response.ok || data.error)
    throw new RequestError(
      response.status,
      data.error || "CRM is temporarily unavailable.",
    );
  return data;
}

const limit = 100;
type Code = { value: string; expiresAt: number; grantId: string };

function ConnectionCode({ code, hide }: { code: Code; hide: () => void }) {
  const [seconds, setSeconds] = useState(() =>
    Math.max(0, Math.ceil((code.expiresAt - Date.now()) / 1000)),
  );
  const [message, setMessage] = useState("");
  useEffect(() => {
    const tick = () =>
      setSeconds(Math.max(0, Math.ceil((code.expiresAt - Date.now()) / 1000)));
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [code]);
  return (
    <section className="integration-card">
      <h2>Finish in your companion</h2>
      <p>
        Paste this one-time code into the local Bittrees AI window that started
        this connection. Do not share it.
      </p>
      <label>
        Connection code
        <input
          readOnly
          value={code.value}
          autoComplete="off"
          onFocus={(e) => e.target.select()}
        />
      </label>
      <p role="timer">
        Expires in {seconds} {seconds === 1 ? "second" : "seconds"}
      </p>
      <div className="ai-actions">
        <button
          className="button primary"
          disabled={!seconds}
          onClick={async () => {
            if (Date.now() >= code.expiresAt) return;
            try {
              await navigator.clipboard.writeText(code.value);
              setMessage("Code copied.");
            } catch {
              setMessage(
                "Could not copy. Select the code and copy it manually.",
              );
            }
          }}
        >
          Copy code
        </button>
        <button className="button" onClick={hide}>
          Hide code
        </button>
      </div>
      {message && <p role="status">{message}</p>}
    </section>
  );
}

export default function Consent() {
  const [workspaces, setWorkspaces] = useState<{ id: string; name: string }[]>(
      [],
    ),
    [workspace, setWorkspace] = useState(""),
    [records, setRecords] = useState<Choice[]>([]),
    [selected, setSelected] = useState<string[]>([]),
    [grants, setGrants] = useState<Grant[]>([]);
  const [session, setSession] = useState<
      "loading" | "ready" | "signedOut" | "failed"
    >("loading"),
    [attempt, setAttempt] = useState(0),
    [search, setSearch] = useState(""),
    [loadingRecords, setLoadingRecords] = useState(false),
    [notice, setNotice] = useState(""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [challenge, setChallenge] = useState(""),
    [days, setDays] = useState(1),
    [review, setReview] = useState(false),
    [code, setCode] = useState<Code | null>(null),
    [truncated, setTruncated] = useState(false);
  const [reviewId, setReviewId] = useState("");
  const query = search.trim().toLowerCase();
  const visible = records.filter(
    (r) => r.name.toLowerCase().includes(query) || r.kind.includes(query),
  );
  const allVisible = [...new Set([...selected, ...visible.map((r) => r.id)])];
  const overLimit = allVisible.length > limit;
  const request = useRef(0);
  async function action(fn: () => Promise<void>) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Please try again.");
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    let active = true;
    const params = new URLSearchParams(location.search);
    setChallenge(params.get("challenge") || "");
    setReviewId(params.get("review") || "");
    async function load() {
      try {
        const me = await api("me");
        if (!active) return;
        const connections = await api("integrations/ai/connections");
        if (!active) return;
        setWorkspaces(me.workspaces);
        setGrants(connections);
        setSession("ready");
      } catch (e) {
        if (!active) return;
        if (e instanceof RequestError && e.status === 401) {
          setSession("signedOut");
        } else {
          setSession("failed");
          setError(
            e instanceof Error ? e.message : "Could not load connections.",
          );
        }
      }
    }
    void load();
    return () => {
      active = false;
    };
  }, [attempt]);
  useEffect(() => {
    if (!code) return;
    const timer = setTimeout(
      () => {
        setCode(null);
        setNotice("Connection code expired.");
      },
      Math.max(0, code.expiresAt - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [code]);
  async function chooseWorkspace(id: string) {
    const current = ++request.current;
    setWorkspace(id);
    setRecords([]);
    setSelected([]);
    setReview(false);
    setSearch("");
    setTruncated(false);
    setError("");
    setNotice("");
    if (!id) return;
    setLoadingRecords(true);
    await action(async () => {
      const data = await api(
        "integrations/ai/choices?workspace=" + encodeURIComponent(id),
      );
      if (current === request.current) {
        setRecords(data.items);
        setTruncated(data.truncated);
      }
    });
    if (current === request.current) setLoadingRecords(false);
  }
  return (
    <main className="integration-page">
      <a href="/">Bittrees CRM</a>
      <p>
        <a href="/connect/ai/leads">Find organizations with your AI agent</a>
      </p>
      <h1>Connect your local AI</h1>
      <p>
        Choose exactly which shared CRM records the companion may read. Private
        owner notes stay excluded.
      </p>
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      {session === "loading" ? (
        <p role="status">Loading your CRM account and connections…</p>
      ) : session !== "ready" ? (
        <section className="integration-card">
          {session === "signedOut" && (
            <>
              <p>Sign in to CRM, then return to this page.</p>
              <a href="/" target="_blank" rel="noreferrer">
                Open CRM sign-in
              </a>
            </>
          )}
          <button
            className="button"
            onClick={() => {
              setError("");
              setSession("loading");
              setAttempt((n) => n + 1);
            }}
          >
            {session === "failed" ? "Try again" : "Refresh account"}
          </button>
        </section>
      ) : (
        <>
          {reviewId && <ExactReview id={reviewId} api={api} />}
          {code ? (
            <ConnectionCode code={code} hide={() => setCode(null)} />
          ) : /^[A-Za-z0-9_-]{43}$/.test(challenge) ? (
            <section className="integration-card">
              <h2>Select records</h2>
              <label htmlFor="ai-workspace">Workspace</label>
              <select
                id="ai-workspace"
                disabled={busy || review}
                value={workspace}
                onChange={(e) => void chooseWorkspace(e.target.value)}
              >
                <option value="">Choose workspace</option>
                {workspaces.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.name}
                  </option>
                ))}
              </select>
              {truncated && (
                <p>
                  Search covers only the first 1,000 visible records in this
                  workspace.
                </p>
              )}
              {!review ? (
                <>
                  {loadingRecords && <p role="status">Loading records…</p>}
                  {workspace &&
                    !loadingRecords &&
                    !error &&
                    !records.length && (
                      <p>No visible records in this workspace.</p>
                    )}
                  {!!records.length && (
                    <fieldset disabled={busy}>
                      <legend>Records</legend>
                      <label>
                        Search by name or record type
                        <input
                          type="search"
                          value={search}
                          onChange={(e) => setSearch(e.target.value)}
                        />
                      </label>
                      <p role="status">
                        {selected.length} of {limit} selected · {visible.length}{" "}
                        visible
                      </p>
                      <div className="ai-actions">
                        <button
                          className="button"
                          disabled={
                            overLimit || allVisible.length === selected.length
                          }
                          onClick={() => setSelected(allVisible)}
                        >
                          Select all visible
                        </button>
                        <button
                          className="button"
                          disabled={!selected.length}
                          onClick={() => setSelected([])}
                        >
                          Clear selection
                        </button>
                      </div>
                      {overLimit && (
                        <p>
                          Narrow your search or clear selections to stay within
                          the {limit}-record limit.
                        </p>
                      )}
                      {!visible.length && <p>No matching records.</p>}
                      <div className="ai-records">
                        {visible.map((r) => (
                          <label className="checkbox-label" key={r.id}>
                            <input
                              type="checkbox"
                              checked={selected.includes(r.id)}
                              disabled={
                                !selected.includes(r.id) &&
                                selected.length >= limit
                              }
                              onChange={(e) =>
                                setSelected((old) =>
                                  e.target.checked
                                    ? [...old, r.id]
                                    : old.filter((id) => id !== r.id),
                                )
                              }
                            />
                            {r.name} · {r.kind}
                          </label>
                        ))}
                      </div>
                    </fieldset>
                  )}
                  <label htmlFor="ai-expiry">Connection expires after</label>
                  <select
                    id="ai-expiry"
                    disabled={busy}
                    value={days}
                    onChange={(e) => setDays(Number(e.target.value))}
                  >
                    {[1, 7, 30].map((n) => (
                      <option key={n} value={n}>
                        {n} {n === 1 ? "day" : "days"}
                      </option>
                    ))}
                  </select>
                  <button
                    className="button primary"
                    disabled={busy || !selected.length}
                    onClick={() => setReview(true)}
                  >
                    Review connection
                  </button>
                </>
              ) : (
                <>
                  <h3>
                    Allow read access to {selected.length} selected{" "}
                    {selected.length === 1 ? "record" : "records"}
                  </h3>
                  <ul>
                    {records
                      .filter((r) => selected.includes(r.id))
                      .map((r) => (
                        <li key={r.id}>
                          {r.name} ({r.kind})
                        </li>
                      ))}
                  </ul>
                  <p>
                    The companion may read the current shared contents of these
                    records for {days} {days === 1 ? "day" : "days"}, while your
                    CRM access permits it. This includes their shared contact
                    and business fields. It does not include other records, new
                    children, private owner notes, workspace administration or
                    permission to create or change records.
                  </p>
                  <p>
                    You can revoke future access below. Copies already processed
                    on your Mac follow its deletion controls.
                  </p>
                  <div className="ai-actions">
                    <button
                      className="button"
                      disabled={busy}
                      onClick={() => setReview(false)}
                    >
                      Change selection
                    </button>
                    <button
                      className="button primary"
                      disabled={busy}
                      onClick={() =>
                        action(async () => {
                          const result = await api(
                            "integrations/ai/authorize",
                            {
                              workspaceId: workspace,
                              recordIds: selected,
                              actions: ["read"],
                              challenge,
                              expiresInDays: days,
                            },
                          );
                          setCode({
                            value: result.code,
                            expiresAt: Date.parse(result.codeExpiresAt),
                            grantId: result.grantId,
                          });
                          setReview(false);
                          setGrants(await api("integrations/ai/connections"));
                        })
                      }
                    >
                      Allow selected read access
                    </button>
                  </div>
                </>
              )}
            </section>
          ) : (
            <p>
              Start a CRM connection from your local Bittrees AI companion to
              select records.
            </p>
          )}
          <section className="integration-card">
            <h2>Your AI connections</h2>
            <p>
              These app connections are separate from human sharing permissions.
            </p>
            {!grants.length && <p>No AI connections.</p>}
            {grants.map((g) => (
              <Connection
                key={g.id}
                grant={g}
                workspace={
                  workspaces.find((w) => w.id === g.workspace_id)?.name ??
                  "Workspace unavailable"
                }
                busy={busy}
                onPermissionChange={(permission) =>
                  setGrants((list) =>
                    list.map((item) =>
                      item.id === g.id
                        ? { ...item, write_permission: permission }
                        : item,
                    ),
                  )
                }
                onRevoked={() => {
                  if (code?.grantId === g.id) setCode(null);
                }}
              />
            ))}
          </section>
        </>
      )}
    </main>
  );
}

function Connection({
  grant,
  workspace,
  busy,
  onPermissionChange,
  onRevoked,
}: {
  grant: Grant;
  workspace: string;
  busy: boolean;
  onPermissionChange: (permission: WritePermission | null) => void;
  onRevoked: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const [writing, setWriting] = useState(false);
  const [revoking, setRevoking] = useState(false);
  const [revoked, setRevoked] = useState(false);
  const [error, setError] = useState("");
  async function revoke() {
    setRevoking(true);
    setError("");
    try {
      await api("integrations/ai/connections", { id: grant.id }, "DELETE");
      setRevoked(true);
      setConfirming(false);
      onRevoked();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not revoke connection.");
    } finally {
      setRevoking(false);
    }
  }
  const expired = useExpired(grant.expires_at);
  const active = !revoked && !grant.revoked_at && !expired;
  const writeExpired = useExpired(grant.write_permission?.expires_at);
  const permission = active && !writeExpired ? grant.write_permission : null;
  const labels = new Map(grant.records.map((r) => [r.id, r]));
  const target = permission && labels.get(permission.target_id);
  const destination = target?.name ?? "Unavailable destination";
  return (
    <details
      className="ai-connection"
      onToggle={(e) => {
        if (!e.currentTarget.open) setConfirming(false);
      }}
    >
      <summary>
        <strong>{workspace}</strong> · {grant.record_ids.length}{" "}
        {grant.record_ids.length === 1 ? "record" : "records"}
        <span className="ai-badges">
          <span className={active ? "badge success" : "badge"}>
            {revoked || grant.revoked_at
              ? "Read revoked"
              : expired
                ? "Read expired"
                : "Read grant"}
          </span>
          <span className={permission ? "badge success" : "badge"}>
            {permission ? "Reviewed writes" : "No writes"}
          </span>
        </span>
      </summary>
      <dl className="ai-facts">
        <dt>Created</dt>
        <dd>{new Date(grant.created_at).toLocaleString()}</dd>
        <dt>Expires</dt>
        <dd>{new Date(grant.expires_at).toLocaleString()}</dd>
        <dt>Last used</dt>
        <dd>
          {grant.last_used_at
            ? new Date(grant.last_used_at).toLocaleString()
            : "Not used"}
        </dd>
      </dl>
      <h3>{confirming && active ? "Revoke this connection?" : "Read scope"}</h3>
      {confirming && active && (
        <p>
          Revoke read access to these records in <strong>{workspace}</strong>?
          This ends future access through this connection. Copies already on
          your Mac remain there.
        </p>
      )}
      <ul className="ai-records">
        {grant.record_ids.map((id) => {
          const record = labels.get(id);
          return (
            <li key={id}>
              {record
                ? record.name + " · " + record.kind
                : "Unavailable record"}
              {(!record || confirming) && <small> · {id}</small>}
            </li>
          );
        })}
      </ul>
      {permission && (
        <p>
          Reviewed writes for {permission.kinds.join(" and ")} under{" "}
          <strong>{destination}</strong> ({permission.target_id}){" "}
          {confirming
            ? "will also end"
            : "expire " + new Date(permission.expires_at).toLocaleString()}
          . Each publication requires exact approval.
        </p>
      )}
      {error && <p role="alert">{error}</p>}
      {revoked && <p role="status">Connection revoked.</p>}
      {active &&
        (confirming ? (
          <div className="ai-actions">
            <button
              className="button"
              disabled={busy || revoking}
              onClick={() => {
                setError("");
                setConfirming(false);
              }}
            >
              Cancel
            </button>
            <button
              className="button ai-revoke"
              disabled={busy || revoking}
              onClick={() => void revoke()}
            >
              {revoking ? "Revoking…" : "Confirm revoke connection"}
            </button>
          </div>
        ) : (
          <>
            <WriteConsent
              grantId={grant.id}
              api={api}
              permission={permission}
              destination={destination}
              disabled={busy}
              onBusy={setWriting}
              onPermissionChange={onPermissionChange}
            />
            <button
              className="button ai-revoke"
              disabled={busy || writing}
              onClick={() => setConfirming(true)}
            >
              Revoke connection
            </button>
          </>
        ))}
    </details>
  );
}
