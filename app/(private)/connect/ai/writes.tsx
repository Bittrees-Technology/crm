"use client";
import { useEffect, useState } from "react";
type Api = (path: string, body?: unknown, method?: string) => Promise<any>;
export type WritePermission = {
  target_id: string;
  kinds: string[];
  expires_at: string;
};
type Options = {
  targets: { id: string; kind: string; name: string }[];
  permission: (WritePermission & { revoked_at: string | null }) | null;
};

export function useExpired(expiresAt?: string) {
  const [, refresh] = useState(0);
  const deadline = expiresAt ? Date.parse(expiresAt) : 0;
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    function schedule() {
      const remaining = deadline - Date.now();
      if (remaining <= 0) refresh((n) => n + 1);
      // A 30-day grant can exceed the browser's maximum timer delay.
      else timer = setTimeout(schedule, Math.min(remaining, 2_147_483_647));
    }
    if (deadline) schedule();
    return () => clearTimeout(timer);
  }, [deadline]);
  return !(deadline > Date.now());
}

export function WriteConsent({
  grantId,
  api,
  permission,
  destination,
  disabled,
  onBusy,
  onPermissionChange,
}: {
  grantId: string;
  api: Api;
  permission: WritePermission | null;
  destination: string;
  disabled: boolean;
  onBusy: (busy: boolean) => void;
  onPermissionChange: (permission: WritePermission | null) => void;
}) {
  const [options, setOptions] = useState<Options | null>(null),
    [target, setTarget] = useState(""),
    [kinds, setKinds] = useState<string[]>([]),
    [days, setDays] = useState(1),
    [review, setReview] = useState(false),
    [pending, setPending] = useState(false),
    [status, setStatus] = useState(""),
    [error, setError] = useState("");
  const busy = disabled || pending;
  const act = async (fn: () => Promise<void>) => {
    setPending(true);
    onBusy(true);
    setStatus("");
    setError("");
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not complete request.");
    } finally {
      setPending(false);
      onBusy(false);
    }
  };
  const load = async () => {
    const data: Options = await api(
      "integrations/ai/writes/options?grantId=" + grantId,
    );
    setOptions(data);
    onPermissionChange(
      data.permission &&
        !data.permission.revoked_at &&
        Date.parse(data.permission.expires_at) > Date.now()
        ? data.permission
        : null,
    );
    setTarget(data.permission?.target_id ?? data.targets[0]?.id ?? "");
  };
  return (
    <section className="ai-writes">
      <h3>Optional reviewed writes</h3>
      <div role="status">{pending ? "Updating write settings…" : status}</div>
      {permission && (
        <button
          className="button ai-revoke"
          disabled={busy}
          onClick={() => {
            if (
              !confirm(
                "Revoke reviewed writes for " +
                  permission.kinds.join(" and ") +
                  " under " +
                  destination +
                  " (" +
                  permission.target_id +
                  ")? Read access stays unchanged. Published records remain in CRM.",
              )
            )
              return;
            void act(async () => {
              await api("integrations/ai/writes/revoke", { grantId });
              onPermissionChange(null);
              setReview(false);
              setKinds([]);
              setStatus("Write permission revoked. Read access is unchanged.");
            });
          }}
        >
          Revoke write permission
        </button>
      )}
      {error && <p role="alert">{error}</p>}
      {!options ? (
        <button
          className="button"
          disabled={busy}
          onClick={() => void act(load)}
        >
          Manage reviewed writes
        </button>
      ) : (
        <>
          {!review ? (
            <>
              <label htmlFor={"write-target-" + grantId}>
                Write destination
              </label>
              <select
                id={"write-target-" + grantId}
                disabled={busy}
                value={target}
                onChange={(e) => setTarget(e.target.value)}
              >
                <option value="">Choose a selected destination</option>
                {options.targets.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name} · {t.kind}
                  </option>
                ))}
              </select>
              <fieldset disabled={busy}>
                <legend>Allowed new records</legend>
                {["notes", "tasks"].map((kind) => (
                  <label className="checkbox-label" key={kind}>
                    <input
                      type="checkbox"
                      checked={kinds.includes(kind)}
                      onChange={(e) =>
                        setKinds((v) =>
                          e.target.checked
                            ? [...v, kind]
                            : v.filter((k) => k !== kind),
                        )
                      }
                    />
                    {kind === "notes" ? "Create notes" : "Create tasks"}
                  </label>
                ))}
              </fieldset>
              <label htmlFor={"write-days-" + grantId}>
                Write permission expires after
              </label>
              <select
                id={"write-days-" + grantId}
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
                className="button"
                disabled={busy || !target || !kinds.length}
                onClick={() => setReview(true)}
              >
                Review write permission
              </button>
            </>
          ) : (
            <>
              <p>
                Allow this companion to submit {kinds.join(" and ")} proposals
                under {options.targets.find((t) => t.id === target)?.name}, for
                at most {days} {days === 1 ? "day" : "days"} and never beyond
                the read grant. Each exact proposal still requires your approval
                here before publication. Published records inherit the
                destination's sharing.
              </p>
              <button
                className="button"
                disabled={busy}
                onClick={() => setReview(false)}
              >
                Change write permission
              </button>
              <button
                className="button primary"
                disabled={busy}
                onClick={() =>
                  void act(async () => {
                    await api("integrations/ai/writes/authorize", {
                      grantId,
                      targetId: target,
                      kinds,
                      expiresInDays: days,
                    });
                    setReview(false);
                    setKinds([]);
                    setStatus(
                      "Write permission saved. Each proposal still requires approval.",
                    );
                    await load();
                  })
                }
              >
                Allow reviewed writes
              </button>
            </>
          )}
        </>
      )}
    </section>
  );
}
type Review = {
  reviewId: string;
  digest: string;
  targetName: string;
  audience: { description: string; memberCount: number };
  expiresAt: string;
  approved: boolean;
  payload: {
    targetId: string;
    kind: "notes" | "tasks";
    name: string;
    description: string;
    dueDate: string;
    sources: { id: string; version: number }[];
  };
};

export function ExactReview({ id, api }: { id: string; api: Api }) {
  const [data, setData] = useState<Review | null>(null);
  const [error, setError] = useState("");
  const [state, setState] = useState<
    "loading" | "ready" | "approving" | "deleting" | "deleted"
  >("loading");
  const expired = useExpired(data?.expiresAt);
  useEffect(() => {
    let active = true;
    setState("loading");
    setData(null);
    setError("");
    api("integrations/ai/writes/review?id=" + encodeURIComponent(id))
      .then((review: Review) => {
        if (review.reviewId !== id)
          throw Error("The returned review ID does not match this request.");
        if (active) setData(review);
      })
      .catch((e) => {
        if (active) setError(e.message);
      })
      .finally(() => {
        if (active) setState("ready");
      });
    return () => {
      active = false;
    };
  }, [id, api]);

  async function approve(review: Review) {
    if (
      state !== "ready" ||
      review.reviewId !== id ||
      Date.parse(review.expiresAt) <= Date.now()
    )
      return;
    setState("approving");
    try {
      await api("integrations/ai/writes/approve", {
        reviewId: review.reviewId,
        digest: review.digest,
      });
      setData({ ...review, approved: true });
    } catch (e) {
      setError(e instanceof Error ? e.message : "Approval failed.");
    } finally {
      setState("ready");
    }
  }

  async function deleteCopy() {
    if (
      !confirm(
        "Delete this proposal copy and cancel any unpublished approval? Published CRM records remain separate.",
      )
    )
      return;
    setState("deleting");
    try {
      await api("integrations/ai/writes/review", { reviewId: id }, "DELETE");
      setData(null);
      setState("deleted");
      setError("");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Deletion failed.");
      setState("ready");
    }
  }

  const messages = {
    loading: "Loading exact proposal…",
    approving: "Approving exact proposal…",
    deleting: "Deleting proposal copy…",
    deleted:
      "Proposal copy deleted. Any published CRM record remains in CRM and can be deleted there.",
    ready:
      !data || error
        ? ""
        : expired
          ? "Review expired. Request a new review in the companion."
          : data.approved
            ? "Approved. Return to the companion to publish this exact proposal."
            : "Awaiting your approval.",
  };
  return (
    <section className="integration-card">
      <h2>Review exact CRM publication</h2>
      <p>
        Review ID <code>{id}</code>
      </p>
      <p role="status">{messages[state]}</p>
      {error && <p role="alert">{error}</p>}
      {data && data.reviewId === id && (
        <>
          <dl className="ai-facts">
            <dt>Destination</dt>
            <dd>
              <strong>{data.targetName}</strong>{" "}
              <small>({data.payload.targetId})</small>
            </dd>
            <dt>Audience</dt>
            <dd>
              {data.audience.description} · {data.audience.memberCount}{" "}
              {data.audience.memberCount === 1 ? "person" : "people"}
            </dd>
            <dt>Review expires</dt>
            <dd>
              <time dateTime={data.expiresAt}>
                {new Date(data.expiresAt).toLocaleString()}
              </time>
            </dd>
          </dl>
          <h3>New {data.payload.kind === "tasks" ? "task" : "note"}</h3>
          <strong className="review-text">{data.payload.name}</strong>
          <pre className="review-text">
            {data.payload.description || <em>No description</em>}
          </pre>
          <p>
            Due date: {data.payload.dueDate || "None"} · Assigned owner: none
          </p>
          <details>
            <summary>
              Source record versions ({data.payload.sources.length})
            </summary>
            <ul>
              {data.payload.sources.map((s) => (
                <li key={s.id}>
                  {s.id} · version {s.version}
                </li>
              ))}
            </ul>
          </details>
          <p>
            Changes to sharing or source records require a fresh review.
            Approval alone does not publish this proposal or change existing CRM
            records.
          </p>
          {!data.approved && (
            <button
              className="button primary"
              disabled={state !== "ready" || !!error || expired}
              onClick={() => void approve(data)}
            >
              Approve exact proposal
            </button>
          )}
        </>
      )}
      {state !== "deleted" && (
        <button
          className="button"
          disabled={state !== "ready"}
          onClick={() => void deleteCopy()}
        >
          Delete proposal copy
        </button>
      )}
    </section>
  );
}
