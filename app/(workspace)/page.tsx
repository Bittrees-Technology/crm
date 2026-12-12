"use client";
import {
  contactFields,
  matchesContactAvailability,
  normalizeContactAvailability,
  type ContactAvailability,
} from "@/lib/contact-availability";
import { ContactMethodsEditor } from "../components/contact-methods";
import { ProductSwitcher } from "../components/product-switcher";
import { RecordProfile, RelatedRecords } from "../components/record-profile";
import { ContactResearchImport } from "../components/contact-research";
import { StandingImport } from "../components/standing-import";
import { standingFor, standingOrder } from "@/lib/organization-standing-model";
import { InvestorResearch } from "../components/investor-research";
import {useSharedSignIn} from "../../shared/sso/useSharedSignIn.jsx";
import { LoginPanel, EmailSignIn, EthereumSignIn } from "../shared/login/LoginPanel.jsx";
import { sameImportIdentity } from "@/lib/import-matches";
import { calendarDay, matchesFollowup } from "@/lib/followups";
import { defaultDigestOptions, type DigestOptions } from "@/lib/digest-options";
import { ApiError, loadWorkspacePages } from "@/lib/workspace-loader";
import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import {
  walletIdentity,
  walletError,
  type EthereumProvider,
} from "@/lib/auth-client";
import Papa from "papaparse";
import { RecordSharing, AccessInspector } from "../components/sharing";
import {
  ScopePicker,
  MemberAccess,
  WorkspaceActions,
} from "../components/workspace-controls";
import {
  typeOptions,
  normalizeType,
  defaultType,
  typeKey,
} from "@/lib/opportunity-types";
import {
  currencyGroups,
  currencyCodes,
  amountPattern,
  formatAmount as money,
  sumAmounts,
} from "@/lib/currencies";
import {
  ArrowDownToLine,
  ArrowRight,
  ArrowUpRight,
  Check,
  CheckCheck,
  ChevronDown,
  CirclePlus,
  Clock3,
  ContactRound,
  FolderOpen,
  LayoutDashboard,
  Link2,
  ListTodo,
  LoaderCircle,
  LogOut,
  Menu,
  Plus,
  RefreshCw,
  Search,
  Settings2,
  ShieldCheck,
  Sprout,
  TrendingUp,
  Users,
  Wallet,
  X,
  Building2,
  FileText,
  LayoutGrid,
  List,
  Mail,
} from "lucide-react";
import {
  recordSchema,
  stages,
  type CrmRecord,
  type OwnerRecordFields,
  type Kind,
  type RecordData,
} from "@/lib/model";

import {
  QuickActions,
  BackupIdentity,
  RelationshipTimeline,
  DigestSettings,
  InviteManager,
} from "../components/coordination";

type SavedView = {
  name: string;
  page: Page;
  search: string;
  filter: string;
  board: boolean;
  contactAvailability?: ContactAvailability;
  standingTier?: string;
  standingSort?: string;
};
type Member = {
  id: string;
  name: string;
  role: string;
  scope_ids?: string[] | null;
};
type Me = {
  features?: { leads: boolean; ai: boolean };
  opportunityTypes?: string[];
  user: { id: string; name: string };
  workspaces: { id: string; name: string; role: string }[];
  identities: { kind: string; value: string }[];
};
type Snapshot = {
  revision?: string;
  limited?: boolean;
  role: string;
  records: CrmRecord[];
  members: Member[];
  audit: {
    id: string;
    action: string;
    actor: string;
    created_at: string;
    detail: { name?: string };
  }[];
};
type Page = "today" | Kind | "reports" | "settings";
const labels: Record<Page, string> = {
  today: "Today",
  people: "People",
  organizations: "Organizations",
  opportunities: "Opportunities",
  projects: "Projects",
  tasks: "Tasks",
  notes: "Notes",
  reports: "Reports",
  settings: "Settings",
};
const icons: Record<Page, typeof Users> = {
  today: LayoutDashboard,
  people: ContactRound,
  organizations: Building2,
  opportunities: TrendingUp,
  projects: FolderOpen,
  tasks: ListTodo,
  notes: FileText,
  reports: LayoutGrid,
  settings: Settings2,
};
const today = () => new Date().toLocaleDateString("en-CA");
const dateLabel = (v: string) =>
  v
    ? new Date(v + "T12:00:00").toLocaleDateString(undefined, {
        month: "short",
        day: "numeric",
      })
    : "No date";
const initials = (s: string) =>
  s
    .split(/[ @]/)
    .slice(0, 2)
    .map((v) => v[0])
    .join("")
    .toUpperCase();
async function api(
  path: string,
  method = "GET",
  body?: unknown,
  signal?: AbortSignal,
) {
  let response: Response;
  try {
    response = await fetch("/api/" + path, {
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(15000)])
        : AbortSignal.timeout(15000),
      method,
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (e) {
    throw new Error(
      (e as Error).name === "TimeoutError"
        ? "The request took too long. Your changes may have saved; refresh before trying again."
        : "Could not connect. Check your connection and try again.",
    );
  }
  let data;
  try {
    data = await response.json();
  } catch {
    throw new Error(
      "The service returned an unreadable response. Refresh to check your changes before trying again.",
    );
  }
  if (response.status === 401 && !path.startsWith("auth/"))
    window.dispatchEvent(new Event("crm-session-expired"));
  if (!response.ok)
    throw new ApiError(data.error || "Something went wrong.", response.status);
  return data;
}
function Modal({
  title,
  children,
  onClose,
  wide = false,
}: {
  title: string;
  children: ReactNode;
  onClose: () => void;
  wide?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    ref.current?.showModal();
  }, []);
  return (
    <dialog
      className={wide ? "modal wide" : "modal"}
      ref={ref}
      aria-label={title}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
    >
      <div className="modal-head">
        <h2>{title}</h2>
        <button
          data-insights="close"
          className="icon-button"
          onClick={onClose}
          aria-label="Close"
        >
          <X size={20} />
        </button>
      </div>
      {children}
    </dialog>
  );
}
function Brand() {
  return (
    <div className="brand">
      <span className="brand-mark">
        <Sprout size={23} />
      </span>
      <span>
        bittrees<span className="brand-sub">CRM</span>
      </span>
    </div>
  );
}
type RecoveryAccount = {
  name: string;
  identities: { kind: string; value: string }[];
  workspaces: { id: string; name: string; role: string; records: number }[];
};
type RecoveryPreview = {
  token: string;
  current: RecoveryAccount;
  other: RecoveryAccount;
};
function AccountRecovery({
  preview,
  onSuccess,
  onCancel,
}: {
  preview: RecoveryPreview;
  onSuccess: () => void | Promise<void>;
  onCancel: () => void;
}) {
  const [phase, setPhase] = useState<"review" | "verify" | "confirm">("review");
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  if (phase === "verify")
    return (
      <Auth
        link
        recoveryToken={preview.token}
        allowedIdentities={preview.current.identities}
        initialEmail={
          preview.current.identities.find((i) => i.kind === "email")?.value ||
          ""
        }
        onSuccess={() => setPhase("confirm")}
        onClose={() => setPhase("review")}
      />
    );
  return (
    <div className="auth-form recovery-form">
      <span className="eyebrow">ACCOUNT RECOVERY</span>
      <h1>Two accounts, one person?</h1>
      <p>
        You verified a sign-in method that belongs to another account. You can
        combine them after verifying your current account too.
      </p>
      {[
        ["Your current account", preview.current],
        ["The other account", preview.other],
      ].map(([title, account]) => {
        const a = account as RecoveryAccount;
        return (
          <section className="recovery-account" key={title as string}>
            <h3>
              {title as string}: {a.name}
            </h3>
            <ul className="verified-methods">
              {a.identities.map((i) => (
                <li key={i.kind + i.value}>
                  {i.kind === "email" ? "Email" : "Wallet"}: {i.value}
                </li>
              ))}
            </ul>
            <p className="small">
              {a.workspaces.length} workspace
              {a.workspaces.length === 1 ? "" : "s"}
            </p>
            <ul>
              {a.workspaces.map((w) => (
                <li key={w.id}>
                  {w.name} · {w.role} · {w.records} records
                </li>
              ))}
            </ul>
          </section>
        );
      })}
      <p className="small">
        All sign-in methods and workspace access will use your current account.
        Workspaces stay separate, records are kept, and assigned work moves to
        your current account. Other sessions are signed out and daily digests
        turn off. Combining cannot be undone in the app.
      </p>
      {phase === "confirm" && (
        <p className="verified" role="status">
          Both accounts verified. Review the details above before combining.
        </p>
      )}
      {error && (
        <div className="error" role="alert">
          {error}
        </div>
      )}
      <div className="recovery-actions">
        <button
          className="button primary full"
          disabled={busy}
          onClick={async () => {
            if (phase === "review") {
              setPhase("verify");
              return;
            }
            setBusy(true);
            setError("");
            try {
              await api("auth/recover", "POST", {
                token: preview.token,
                confirm: true,
              });
              await onSuccess();
            } catch (e) {
              setError((e as Error).message);
            } finally {
              setBusy(false);
            }
          }}
        >
          {busy
            ? "Combining accounts…"
            : phase === "confirm"
              ? "Confirm and combine accounts"
              : "Verify current account"}
        </button>
        <button
          data-insights="keep-accounts-separate"
          type="button"
          className="text-button"
          disabled={busy}
          onClick={onCancel}
        >
          Keep accounts separate
        </button>
      </div>
    </div>
  );
}
function Auth({
  onSuccess,
  link = false,
  onClose,
  initialEmail = "",
  invitation = false,
  recoveryToken,
  allowedIdentities,
  compact = false,
}: {
  onSuccess: () => void | Promise<void>;
  link?: boolean;
  onClose?: () => void;
  initialEmail?: string;
  invitation?: boolean;
  compact?: boolean;
  recoveryToken?: string;
  allowedIdentities?: { kind: string; value: string }[];
}) {
  const [email, setEmail] = useState(initialEmail),
    [code, setCode] = useState(""),
    [challenge, setChallenge] = useState(""),
    [operation, setOperation] = useState(""),
    [error, setError] = useState(""),
    [config, setConfig] = useState({
      emailEnabled: false,
      developmentEmail: false,
    });
  const flow = useRef<{ id: number; controller: AbortController } | null>(null);
  const nextFlow = useRef(0);
  const [recovery, setRecovery] = useState<RecoveryPreview | null>(null);
  const busy = !!operation;
  useEffect(() => {
    api("config")
      .then(setConfig)
      .catch(() => setError("Could not load sign-in options. Please refresh."));
    return () => flow.current?.controller.abort();
  }, []);
  function cancel() {
    flow.current?.controller.abort();
    flow.current = null;
    setOperation("");
    setError(
      "Verification cancelled. Dismiss any open wallet request before retrying or using email.",
    );
  }
  async function run(
    type: string,
    fn: (
      request: (path: string, body: unknown) => Promise<any>,
      signal: AbortSignal,
      step: (s: string) => void,
    ) => Promise<void>,
  ) {
    const current = {
      id: ++nextFlow.current,
      controller: new AbortController(),
    };
    flow.current?.controller.abort();
    flow.current = current;
    setOperation(type);
    setError("");
    const isCurrent = () => flow.current?.id === current.id;
    const request = async (path: string, body: unknown) => {
      if (!isCurrent() || current.controller.signal.aborted)
        throw new Error("Verification cancelled.");
      const r = await fetch("/api/" + path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          path === "auth/challenge" && recoveryToken
            ? { ...(body as object), recoveryToken }
            : body,
        ),
        signal: AbortSignal.any([
          current.controller.signal,
          AbortSignal.timeout(15000),
        ]),
      });
      const data = await r.json();
      if (!r.ok) throw new Error(data.error || "Verification failed.");
      return data;
    };
    try {
      await fn(request, current.controller.signal, (s) => {
        if (isCurrent()) setOperation(s);
      });
    } catch (e) {
      if (isCurrent())
        setError(
          (e as Error).name === "TimeoutError"
            ? "The service took too long. Please retry."
            : walletError(e),
        );
    } finally {
      if (isCurrent()) {
        setOperation("");
        flow.current = null;
      }
    }
  }
  function emailSubmit(e: FormEvent) {
    e.preventDefault();
    void run(challenge ? "email-verify" : "email-send", async (request) => {
      if (challenge) {
        const result = await request("auth/verify", {
          id: challenge,
          proof: code,
          recover: link,
        });
        if (result.recovery) setRecovery(result.recovery);
        else await onSuccess();
      } else {
        const r = await request("auth/challenge", {
          kind: "email",
          value: email,
          link,
        });
        setChallenge(r.id);
      }
    });
  }
  function wallet() {
    void run("wallet-connect", async (request, signal, step) => {
      const ethereum = (window as unknown as { ethereum?: EthereumProvider })
        .ethereum;
      if (!ethereum)
        throw new Error(
          "No Ethereum wallet is available in this browser. Open this site in your wallet browser or a browser with your wallet extension enabled. Email sign-in works here too.",
        );
      const result = await walletIdentity(
        ethereum,
        signal,
        step,
        request,
        link,
      );
      if (!signal.aborted) {
        if (result.recovery) setRecovery(result.recovery);
        else await onSuccess();
      }
    });
  }
  const walletStatus: Record<string, string> = {
    "wallet-connect": "Open your wallet to connect…",
    "wallet-sign": "Approve the sign-in message in your wallet…",
    "wallet-verify": "Confirming your identity…",
  };
  if (recovery)
    return (
      <AccountRecovery
        preview={recovery}
        onSuccess={onSuccess}
        onCancel={() => {
          setRecovery(null);
          setChallenge("");
          setCode("");
          setError("");
        }}
      />
    );
  const form = <LoginPanel product="CRM"
    title={recoveryToken ? "Verify your current account" : link ? "Add a sign-in method" : "Sign in"}
    description={recoveryToken ? "Use a sign-in method already linked to your current account." : link ? "Verify an email or Ethereum wallet to use it with your existing account." : "Use your email address or Ethereum wallet."}
    email={(!allowedIdentities||allowedIdentities.some(i=>i.kind==='email'))&&<EmailSignIn email={email} onEmailChange={setEmail} challenge={challenge} code={code} onCodeChange={setCode} onSubmit={emailSubmit} onReset={()=>{setChallenge('');setCode('');}} busy={busy} disabled={!config.emailEnabled}/>}
    wallet={(!allowedIdentities||allowedIdentities.some(i=>i.kind==='ethereum'))&&<>
      <EthereumSignIn busy={busy} onClick={wallet} label={recoveryToken?'Verify current wallet':link?'Link Ethereum wallet':'Sign in with Ethereum'}/>
      {operation.startsWith("wallet-") && (
        <div className="verification-progress" role="status">
          <p>{walletStatus[operation]}</p>
          <p className="small">
            The request may be behind this window. Open your wallet extension or
            wallet app.
          </p>
          {operation !== "wallet-verify" && (
            <button
              data-insights="cancel-wallet-request-/-use-email"
              type="button"
              className="text-button"
              onClick={cancel}
            >
              Cancel wallet request / use email
            </button>
          )}
        </div>
      )}
</>}
    notice={<>{!config.emailEnabled && (
        <p className="small">
          Email delivery is being configured. You can sign in with an Ethereum
          wallet now.
        </p>
      )}
      {config.developmentEmail && (
        <p className="small">
          Local development: verification codes appear in the server console.
        </p>
      )}
      {error && (
        <div className="error" role="alert">
          {error}
        </div>
      )}</>}
    footer={<>{!link&&!compact&&<p>New users receive a private workspace. Link another sign-in method in Settings.</p>}{onClose&&<button type="button" className="text-button" onClick={onClose}>Cancel</button>}</>}
  >      {invitation && (
        <div className="invite-banner">
          You have a workspace invitation. Sign in with the invited email or
          wallet. You can also link the invited identity to an existing account.
        </div>
      )}
      {allowedIdentities && (
        <ul className="verified-methods">
          {allowedIdentities.map((i) => (
            <li key={i.kind + i.value}>
              {i.kind === "email" ? "Email" : "Wallet"}: {i.value}
            </li>
          ))}
        </ul>
      )}
</LoginPanel>;
  if (link || compact) return form;
  return <main className="bt-login-page">{form}<a href="/about" className="small">About Bittrees CRM</a></main>;
}

function ConnectionsAndPermissions({
  features,
  snapshot,
}: {
  features: Me["features"];
  snapshot: Snapshot;
}) {
  const owners = snapshot.members.filter((member) => member.role === "owner");
  return (
    <section className="panel full-span" aria-labelledby="connections-heading">
      <div className="section-heading">
        <h2 id="connections-heading">Connections &amp; permissions</h2>
        <Link2 size={19} aria-hidden="true" />
      </div>
      <div className="settings-form">
        <dl className="workspace-access">
          <div>
            <dt className="small">Your role</dt>
            <dd>{snapshot.members.length ? snapshot.role : "Unavailable"}</dd>
          </div>
          <div>
            <dt className="small">
              Workspace {owners.length > 1 ? "owners" : "owner"}
            </dt>
            <dd>
              {owners.map((owner) => owner.name).join(", ") || "Unavailable"}
            </dd>
          </div>
        </dl>
        <div className="button-stack">
          {features?.leads && (
            <a className="button" href="/connect/ai/projects">
              Local AI
            </a>
          )}
          {features?.ai && (
            <a className="button" href="/connect/ai">
              AI consent
            </a>
          )}
          <a className="button" href="/connect/autonote">
            AutoNote
          </a>
          <a className="button" href="https://roles.bittrees.org">
            Roles <ArrowUpRight size={16} aria-hidden="true" />
          </a>
          <a className="button" href="https://workflow.bittrees.org">
            Workflows <ArrowUpRight size={16} aria-hidden="true" />
          </a>
        </div>
        <p className="small">
          Opening a link grants no access. Connections never change workspace
          roles. Workspace owners manage access here, and Roles manages shared
          Bittrees permissions.
        </p>
      </div>
    </section>
  );
}

export default function App() {
  const [me, setMe] = useState<Me | null>(null),
    [loading, setLoading] = useState(true),
    [demo] = useState(false),
    [workspace, setWorkspace] = useState(""),
    [snapshot, setSnapshot] = useState<Snapshot>({
      role: "viewer",
      records: [],
      members: [],
      audit: [],
    });
  useSharedSignIn(me?.user?.id, !loading);
  const loadingRequest = useRef<AbortController | null>(null);
  const [loadedCount, setLoadedCount] = useState<number | null>(null);
  const quickOperations = useRef(new Map<string, string>());
  const [savedViews, setSavedViews] = useState<SavedView[]>([]);
  const [followupOptions, setFollowupOptions] =
    useState<DigestOptions>(defaultDigestOptions);
  const today = () => calendarDay(new Date(), followupOptions.timeZone);
  const [page, setPage] = useState<Page>("today"),
    [search, setSearch] = useState(""),
    [filter, setFilter] = useState("all"),
    [contactAvailability, setContactAvailability] = useState<ContactAvailability>("all"),
    [board, setBoard] = useState(true),
    [mobile, setMobile] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [notice, setNotice] = useState("");
  useEffect(() => {
    let active = true;
    if (!demo && me?.user.id)
      void api("me/digest")
        .then((d) => {
          if (active) setFollowupOptions(d.options);
        })
        .catch(() => {});
    return () => {
      active = false;
    };
  }, [demo, me?.user.id, page]);
  const [editing, setEditing] = useState<{
      kind: Kind;
      record?: CrmRecord;
      stage?: RecordData["stage"];
    } | null>(null),
    [linking, setLinking] = useState(false),
    [importing, setImporting] = useState(false),
    [standingImport, setStandingImport] = useState(false),
    [contactImport, setContactImport] = useState(false),
    [standingSort, setStandingSort] = useState("default"),
    [standingTier, setStandingTier] = useState("all"),
    [creatingWorkspace, setCreatingWorkspace] = useState(false);
  const [inviteKind, setInviteKind] = useState<"email" | "wallet">("email");
  const [inviteScope, setInviteScope] = useState<string[] | null>(null);
  const [reauth, setReauth] = useState(false);
  const productSummary = useRef<HTMLElement>(null);
  const mobileMenu = useRef<HTMLButtonElement>(null);
  const workspaceRef = useRef(workspace);
  workspaceRef.current = workspace;
  useEffect(() => {
    const expired = () => {
      if (me && !demo) setReauth(true);
    };
    window.addEventListener("crm-session-expired", expired);
    return () => window.removeEventListener("crm-session-expired", expired);
  }, [me, demo]);
  function closeNavigation() {
    setMobile(false);
    mobileMenu.current?.focus();
  }
  useEffect(() => {
    if (!mobile) return;
    productSummary.current?.focus();
    const escape = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeNavigation();
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [mobile]);
  const [inviteRevision, setInviteRevision] = useState(0),
    [inviteInfo, setInviteInfo] = useState<{
      scope_ids: string[] | null;
      name: string;
      email: string | null;
      wallet?: string | null;
      role: string;
    } | null>(null),
    [inviteError, setInviteError] = useState("");
  const [inviteToken, setInviteToken] = useState(""),
    [inviteUrl, setInviteUrl] = useState("");
  function legacyViews(): SavedView[] {
    try {
      const stored = JSON.parse(
        localStorage.getItem(`crm-views:${me?.user.id}:${workspace}`) || "[]",
      );
      return Array.isArray(stored)
        ? stored
            .filter(
              (v) =>
                v &&
                typeof v.name === "string" &&
                typeof v.page === "string" &&
                Object.hasOwn(labels, v.page) &&
                typeof v.search === "string" &&
                typeof v.filter === "string" &&
                typeof v.board === "boolean",
            )
            .slice(-20)
        : [];
    } catch {
      return [];
    }
  }
  function combineViews(server: SavedView[], legacy = legacyViews()) {
    return [
      ...legacy.filter((v) => !server.some((s) => s.name === v.name)),
      ...server,
    ].slice(-20);
  }
  useEffect(() => {
    setSavedViews(legacyViews());
  }, [me?.user.id, workspace]);
  async function saveView() {
    const name = window.prompt("Name this view");
    if (!name?.trim()) return;
    const view = {
      name: name.trim().slice(0, 80),
      page,
      search,
      filter,
      board,
      contactAvailability,
      standingTier,
      standingSort,
    };
    await action(async () => {
      const next = demo
        ? [...savedViews.filter((v) => v.name !== view.name), view].slice(-20)
        : await api("me/views", "POST", { workspaceId: workspace, view });
      const legacy = demo
        ? next
        : legacyViews().filter((v) => v.name !== view.name);
      setSavedViews(demo ? next : combineViews(next, legacy));
      try {
        localStorage.setItem(
          `crm-views:${me?.user.id}:${workspace}`,
          JSON.stringify(legacy),
        );
      } catch {
        /* Server save is already confirmed. */
      }
      notify(
        demo
          ? "Demo view saved in this browser."
          : "View saved to your account.",
      );
    });
  }
  useEffect(() => {
    if (!workspace || !me?.user.id || demo) return;
    let active = true;
    void api("me/views?workspace=" + workspace)
      .then((v) => {
        if (active) setSavedViews(combineViews(v));
      })
      .catch(() => {
        if (active)
          setError("Saved views could not sync. Refresh to try again.");
      });
    return () => {
      active = false;
    };
  }, [workspace, me?.user.id, demo]);
  async function loadMe() {
    const m = await api("me");
    setMe(m);
    const requested =
      new URLSearchParams(window.location.search).get("workspace") || "";
    setWorkspace((w) =>
      !w && m.workspaces.some((a: { id: string }) => a.id === requested)
        ? requested
        : m.workspaces.some((a: { id: string }) => a.id === w)
          ? w
          : m.workspaces[0]?.id || "",
    );
    return m;
  }
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    setInviteToken(params.get("invite") || "");
    if (Object.hasOwn(labels, params.get("view") || ""))
      setPage(params.get("view") as Page);
    loadMe()
      .catch(() => {})
      .finally(() => setLoading(false));
  }, []);
  useEffect(() => {
    let live = true;
    setInviteInfo(null);
    setInviteError("");
    if (inviteToken && me && !demo)
      api("invites/preview", "POST", { token: inviteToken })
        .then((d) => {
          if (live) setInviteInfo(d);
        })
        .catch((e) => {
          if (live) setInviteError(e.message);
        });
    return () => {
      live = false;
    };
  }, [inviteToken, me?.user.id, demo]);
  useEffect(() => {
    const pop = () => {
      const view =
        new URLSearchParams(window.location.search).get("view") || "today";
      if (Object.hasOwn(labels, view)) {
        setPage(view as Page);
        setSearch("");
        setFilter("all");
        setMobile(false);
      }
    };
    window.addEventListener("popstate", pop);
    return () => window.removeEventListener("popstate", pop);
  }, []);
  async function createInvitation(
    email: string,
    role: string,
    scopeIds: string[] | null = null,
    kind: "email" | "wallet" = "email",
  ) {
    const r = await api("workspaces/" + workspace + "/invites", "POST", {
      [kind]: email,
      role,
      scopeIds,
    });
    setInviteUrl(window.location.origin + "/?invite=" + r.token);
    setInviteRevision((v) => v + 1);
    notify(
      "New invitation link ready. Copy it and share it with the recipient.",
    );
  }
  async function quickUpdate(record: CrmRecord, patch: Partial<RecordData>) {
    setBusy(true);
    setError("");
    try {
      if (demo)
        setSnapshot((s) => ({
          ...s,
          records: s.records.map((r) =>
            r.id === record.id
              ? {
                  ...r,
                  data: { ...r.data, ...patch },
                  version: r.version + 1,
                  updated_at: new Date().toISOString(),
                }
              : r,
          ),
        }));
      else {
        const body = {
          id: record.id,
          kind: record.kind,
          version: record.version,
          data: { ...record.data, ...patch },
        };
        const key = JSON.stringify(body);
        const operationId =
          quickOperations.current.get(key) || crypto.randomUUID();
        quickOperations.current.set(key, operationId);
        const saved = await api(
          "workspaces/" + workspace + "/records",
          "POST",
          {
            operationId,
            id: record.id,
            kind: record.kind,
            version: record.version,
            data: { ...record.data, ...patch },
          },
        );
        applySaved(saved);
        quickOperations.current.delete(key);
      }
      notify("Updated.");
    } catch (e) {
      setError((e as Error).message);
      if (e instanceof ApiError && [403, 404, 409].includes(e.status)) {
        if (e.status !== 409)
          setSnapshot((s) => ({ ...s, records: [], audit: [] }));
        await refresh().catch(() => {});
      }
      throw e;
    } finally {
      setBusy(false);
    }
  }
  function applySaved(
    saved: CrmRecord & { activity?: Snapshot["audit"][number] },
  ) {
    if (workspaceRef.current !== workspace) return;
    loadingRequest.current?.abort();
    const { activity, ...record } = saved;
    setSnapshot((s) => ({
      ...s,
      records: [record, ...s.records.filter((r) => r.id !== record.id)],
      audit: activity
        ? [activity, ...s.audit.filter((a) => a.id !== activity.id)].slice(
            0,
            100,
          )
        : s.audit,
    }));
  }
  async function readWorkspace(requested: string) {
    loadingRequest.current?.abort();
    const controller = new AbortController();
    loadingRequest.current = controller;
    setLoadedCount(0);
    try {
      return await loadWorkspacePages<Snapshot>(
        (path) => api(path, "GET", undefined, controller.signal),
        requested,
        (count) => {
          if (!controller.signal.aborted) setLoadedCount(count);
        },
      );
    } finally {
      if (loadingRequest.current === controller) setLoadedCount(null);
    }
  }
  async function refresh() {
    if (!workspace || demo) return;
    const requested = workspace;
    const s = await readWorkspace(requested);
    if (workspaceRef.current === requested) setSnapshot(s);
  }
  useEffect(() => {
    let cancelled = false;
    setSearch("");
    setFilter("all");
    setEditing(null);
    setInviteUrl("");
    setInviteScope(null);
    if (workspace && !demo) {
      setSnapshot({ role: "viewer", records: [], members: [], audit: [] });
      setBusy(true);
      readWorkspace(workspace)
        .then((s) => {
          if (!cancelled) setSnapshot(s);
        })
        .catch((e) => {
          if (!cancelled) setError(e.message);
        })
        .finally(() => {
          if (!cancelled) setBusy(false);
        });
    }
    return () => {
      cancelled = true;
      loadingRequest.current?.abort();
    };
  }, [workspace, demo]);
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;
  const deferExternalRefresh = !!(busy || editing || importing || linking || creatingWorkspace || reauth);
  useEffect(() => {
    if (!workspace || demo || deferExternalRefresh) return;
    let cancelled = false;
    let checking = false;
    let lastCheck = 0;
    const controller = new AbortController();
    const check = async () => {
      if (cancelled || checking || document.visibilityState !== "visible" ||
          Date.now() - lastCheck < 60_000 || loadingRequest.current) return;
      checking = true;
      lastCheck = Date.now();
      try {
        const current = await api(`workspaces/${workspace}/revision`, "GET", undefined, controller.signal);
        if (cancelled || current.revision === snapshotRef.current.revision) return;
        // Use a separate controller so background checks never cancel a foreground save/load.
        const fresh = await loadWorkspacePages<Snapshot>(
          (path) => api(path, "GET", undefined, controller.signal), workspace,
        );
        if (!cancelled && workspaceRef.current === workspace) setSnapshot(fresh);
      } catch (e) {
        if (!cancelled && e instanceof ApiError && [401, 403, 404].includes(e.status)) {
          setSnapshot({ role: "viewer", records: [], members: [], audit: [] });
          setError(e.message);
        }
        // Transient failures retry next minute without interrupting work.
      } finally {
        checking = false;
      }
    };
    void check();
    const timer = window.setInterval(check, 60_000);
    window.addEventListener("focus", check);
    document.addEventListener("visibilitychange", check);
    return () => {
      cancelled = true;
      controller.abort();
      window.clearInterval(timer);
      window.removeEventListener("focus", check);
      document.removeEventListener("visibilitychange", check);
    };
  }, [workspace, demo, deferExternalRefresh]);
  useEffect(() => {
    if (notice) {
      const t = setTimeout(() => setNotice(""), 5000);
      return () => clearTimeout(t);
    }
  }, [notice]);
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const id = params.get("record");
    if (!id || params.get("workspace") !== workspace) return;
    const record = snapshot.records.find((r) => r.id === id);
    if (record) {
      setEditing({ kind: record.kind, record });
      params.delete("record");
      window.history.replaceState(null, "", "/?" + params.toString());
    }
  }, [snapshot.records, workspace]);
  function notify(s: string) {
    setNotice(s);
    setError("");
  }
  async function action(fn: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await fn();
    } catch (e) {
      setError((e as Error).message);
      if (e instanceof ApiError && [403, 404, 409].includes(e.status)) {
        if (e.status !== 409)
          setSnapshot((s) => ({ ...s, records: [], audit: [] }));
        await refresh().catch(() => {});
      }
    } finally {
      setBusy(false);
    }
  }
  const records = snapshot.records.filter((r) => !r.archived_at),
    canEdit = snapshot.role !== "viewer";
  const nameOf = (id: string) =>
    snapshot.records.find((r) => r.id === id)?.data.name || "—";
  const ownerOf = (id: string) =>
    snapshot.members.find((m) => m.id === id)?.name || "Unassigned";
  const reportCurrencies = currencyCodes.filter((c) =>
    records.some((r) => r.kind === "opportunities" && r.data.currency === c),
  );
  const due = records
    .filter(
      (r) =>
        (followupOptions.workspaceIds === null ||
          followupOptions.workspaceIds.includes(workspace)) &&
        matchesFollowup(r, me?.user.id || "", today(), followupOptions),
    )
    .sort((a, b) => a.data.dueDate.localeCompare(b.data.dueDate));
  const activeOpps = records.filter(
    (r) =>
      r.kind === "opportunities" && !["Won", "Lost"].includes(r.data.stage),
  );
  const contactFilterActive = ["people", "organizations"].includes(page) && contactAvailability !== "all";
  let visible = (
    filter === "archived"
      ? snapshot.records.filter((r) => !!r.archived_at)
      : records
  ).filter(
    (r) =>
      r.kind === page &&
      JSON.stringify(r.data).toLowerCase().includes(search.toLowerCase()),
  );
  if (contactFilterActive)
    visible = visible.filter((r) => matchesContactAvailability(r.data, contactAvailability));
  if (filter === "promising") visible = visible.filter((r) => r.data.investorFit === "Promising fit");
  if (filter === "verified") visible = visible.filter((r) => r.data.investorVerification === "Fully verified");
  if (filter === "research") visible = visible.filter((r) => r.data.investorVerification === "Incomplete");
  if (filter === "mine")
    visible = visible.filter((r) => r.data.ownerId === me?.user.id);
  if (filter === "due")
    visible = visible.filter(
      (r) =>
        r.data.dueDate &&
        r.data.dueDate <= today() &&
        r.data.status !== "Done" &&
        !(r.kind === "opportunities" && ["Won", "Lost"].includes(r.data.stage)),
    );
  if (["people", "organizations"].includes(page)) {
    if (standingTier !== "all") visible = visible.filter((r) => (standingFor(r, records)?.assessment.tier || "none") === standingTier);
    if (standingSort !== "default") visible = [...visible].sort((a, b) => {
      const x = standingFor(a, records)?.assessment, y = standingFor(b, records)?.assessment;
      return (standingSort === "standing" ? standingOrder(x?.tier) - standingOrder(y?.tier)
        : standingSort === "confidence" ? (x?.confidence === "Medium" ? 0 : x ? 1 : 2) - (y?.confidence === "Medium" ? 0 : y ? 1 : 2)
        : standingSort === "queue" ? (x?.reviewQueue || "~").localeCompare(y?.reviewQueue || "~") : 0) || a.data.name.localeCompare(b.data.name);
    });
  }
  async function save(
    kind: Kind,
    data: RecordData,
    record?: CrmRecord,
    ownerFields?: OwnerRecordFields,
    operationId?: string,
  ) {
    let refreshWarning = false;
    await action(async () => {
      if (demo) {
        const r: CrmRecord = {
          id: record?.id || crypto.randomUUID(),
          kind,
          data,
          version: (record?.version || 0) + 1,
          created_at: record?.created_at || new Date().toISOString(),
          updated_at: new Date().toISOString(),
        };
        setSnapshot((s) => ({
          ...s,
          records: [r, ...s.records.filter((v) => v.id !== r.id)],
        }));
      } else {
        const saved = await api(
          "workspaces/" + workspace + "/records",
          "POST",
          {
            operationId,
            kind,
            data,
            id: record?.id,
            version: record?.version,
            ...ownerFields,
          },
        );
        applySaved(saved);
        const graphChanged =
          ownerFields?.visibilityIds !== undefined ||
          (!!record &&
            ["organizationId", "personId", "projectId", "opportunityId"].some(
              (k) =>
                record.data[k as keyof RecordData] !==
                data[k as keyof RecordData],
            ));
        if (graphChanged) {
          // Changed links can change other records' visibility; only publish a fresh complete view.
          try {
            await refresh();
          } catch {
            refreshWarning = true;
            setSnapshot((s) => ({ ...s, records: [], audit: [] }));
          }
        }
      }
      if (kind === "opportunities" && normalizeType(data.category)) {
        const label =
          defaultType(data.category) || normalizeType(data.category);
        setMe((m) =>
          m
            ? {
                ...m,
                opportunityTypes: [
                  ...(m.opportunityTypes || []).filter(
                    (t) => typeKey(t) !== typeKey(label),
                  ),
                  label,
                ],
              }
            : m,
        );
      }
      setEditing(null);
      notify(
        refreshWarning
          ? "Record saved. The workspace could not refresh. Use Refresh to reload your current access."
          : "Record saved.",
      );
    });
  }
  async function remove(record: CrmRecord) {
    const archived = !record.archived_at;
    if (
      !window.confirm(
        `${archived ? "Archive" : "Restore"} “${record.data.name}”? ${archived ? "Links and notes are preserved. You can restore it from the Archived filter." : "It will return to active lists."}`,
      )
    )
      return;
    await action(async () => {
      const result = demo
        ? {
            ...record,
            archived_at: archived ? new Date().toISOString() : null,
            version: record.version + 1,
          }
        : await api("records/archive", "POST", {
            workspaceId: workspace,
            record: { id: record.id, version: record.version, archived },
          });
      applySaved(result);
      setEditing(null);
      notify(
        archived
          ? "Record archived. Use the Archived filter to restore it."
          : "Record restored.",
      );
    });
  }
  function download(content: string, name: string, type: string) {
    const url = URL.createObjectURL(new Blob([content], { type }));
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  async function exportData() {
    await action(async () => {
      const data = demo
        ? snapshot
        : await api("workspaces/" + workspace + "/export");
      download(
        JSON.stringify(data, null, 2),
        "bittrees-crm.json",
        "application/json",
      );
      notify("Workspace exported.");
    });
  }
  function nav(p: Page) {
    const url = new URL(window.location.href);
    url.searchParams.set("view", p);
    window.history.pushState(null, "", url);
    setPage(p);
    setSearch("");
    setFilter("all");
    setMobile(false);
    setError("");
  }
  if (loading)
    return (
      <div className="loading">
        <Sprout size={30} />
        <span>Opening your workspace…</span>
      </div>
    );
  if (!me)
    return (
      <Auth
        invitation={!!inviteToken}
        onSuccess={async () => {
          await loadMe();
        }}
      />
    );
  return (
    <div className="app">
      {mobile && (
        <button
          data-insights="close-navigation"
          className="mobile-backdrop"
          aria-label="Close navigation"
          onClick={closeNavigation}
        />
      )}
      <aside id="workspace-sidebar" className={"sidebar " + (mobile ? "open" : "")}>
        <Brand />
        <ProductSwitcher summaryRef={productSummary} />
        <label className="workspace-select">
          <span className="workspace-icon">
            {initials(
              me.workspaces.find((w) => w.id === workspace)?.name || "W",
            )}
          </span>
          <select
            data-insights="workspace"
            aria-label="Workspace"
            disabled={busy}
            value={workspace}
            onChange={(e) => setWorkspace(e.target.value)}
          >
            {me.workspaces.map((w) => (
              <option key={w.id} value={w.id}>
                {w.name}
              </option>
            ))}
          </select>
          <ChevronDown size={14} />
        </label>
        <div className="nav-label">WORKSPACE</div>
        <nav aria-label="Workspace sections">
          {(
            [
              "today",
              "people",
              "organizations",
              "opportunities",
              "projects",
              "tasks",
              "notes",
              "reports",
            ] as Page[]
          ).map((p) => {
            const Icon = icons[p];
            return (
              <button
                key={p}
                className={page === p ? "nav-item active" : "nav-item"}
                onClick={() => nav(p)}
              >
                <Icon size={18} />
                <span>{labels[p]}</span>
                {p === "tasks" && (
                  <small>
                    {loadedCount !== null
                      ? "…"
                      : records.filter(
                          (r) => r.kind === "tasks" && r.data.status === "Open",
                        ).length}
                  </small>
                )}
              </button>
            );
          })}
        </nav>
        <div className="sidebar-bottom">
          {me.features?.leads && (
            <a className="nav-item" href="/connect/ai/projects">
              Local AI
            </a>
          )}
          <button
            data-insights="settings"
            className={page === "settings" ? "nav-item active" : "nav-item"}
            onClick={() => nav("settings")}
          >
            <Settings2 size={18} />
            Settings
          </button>
          <div className="user-row">
            <span className="avatar small-avatar">
              {initials(me.user.name)}
            </span>
            <div>
              <strong>{me.user.name}</strong>
              <small>
                {loadedCount !== null ? "Loading access…" : snapshot.role}
              </small>
            </div>
            <button
              className="icon-button"
              title="Sign out"
              onClick={() =>
                void action(async () => {
                  if (!demo) await api("auth/logout", "POST");
                  setMe(null);
                  setWorkspace("");
                  setSnapshot({
                    role: "viewer",
                    records: [],
                    members: [],
                    audit: [],
                  });
                  window.history.replaceState(null, "", "/");
                })
              }
            >
              <LogOut size={17} />
            </button>
          </div>
        </div>
      </aside>
      <div className="main">
        <header className="topbar">
          <button
            ref={mobileMenu}
            data-insights="toggle-navigation"
            className="icon-button mobile-menu"
            onClick={() => setMobile(!mobile)}
            aria-controls="workspace-sidebar"
            aria-expanded={mobile}
            aria-label="Toggle navigation"
          >
            <Menu size={20} />
          </button>
          <div className="breadcrumb">
            Workspace <span>/</span> <strong>{labels[page]}</strong>
          </div>
          <div className="top-actions">
            <span className="secure-label">
              <ShieldCheck size={15} />
              Verified session
            </span>
            <button
              className="icon-button"
              disabled={busy}
              title="Refresh workspace"
              onClick={() => void action(refresh)}
            >
              <RefreshCw size={17} className={busy ? "spin" : ""} />
            </button>
          </div>
        </header>
        {loadedCount !== null && (
          <div className="demo-bar" role="status">
            Loading workspace… {loadedCount} records received.
          </div>
        )}
        {snapshot.limited && (
          <div className="demo-bar">
            Limited collaboration{" "}
            <span>
              You can access selected records and the work linked beneath them.
            </span>
          </div>
        )}
        {!me.workspaces.length && (
          <div className="panel-pad">
            <p>You do not belong to a workspace yet.</p>
            <button
              data-insights="create-your-workspace"
              className="button primary"
              onClick={() => setCreatingWorkspace(true)}
            >
              Create your workspace
            </button>
          </div>
        )}
        {error && (
          <div role="alert" className="error global-message">
            {error}
            <button
              data-insights="dismiss-error"
              className="icon-button"
              aria-label="Dismiss error"
              onClick={() => setError("")}
            >
              <X size={16} />
            </button>
          </div>
        )}
        {notice && (
          <div role="status" className="toast">
            <CheckCheck size={18} />
            {notice}
          </div>
        )}
        {inviteToken && !demo && (
          <div className="invite-banner">
            <span>
              {inviteError ||
                (inviteInfo
                  ? `Join ${inviteInfo.name} as ${inviteInfo.role}. ${inviteInfo.scope_ids === null ? "Whole workspace" : "Limited to selected records"}. Invited ${inviteInfo.wallet ? "wallet" : "email"}: ${inviteInfo.wallet || inviteInfo.email}`
                  : "Loading invitation…")}
            </span>
            {inviteInfo &&
              !me.identities.some(
                (i) =>
                  i.kind === (inviteInfo.wallet ? "ethereum" : "email") &&
                  i.value.toLowerCase() ===
                    (inviteInfo.wallet || inviteInfo.email || "").toLowerCase(),
              ) && (
                <button
                  data-insights="verify-invited-email"
                  className="button"
                  onClick={() => setLinking(true)}
                >
                  {inviteInfo.wallet
                    ? "Link invited wallet"
                    : "Verify invited email"}
                </button>
              )}
            <button
              data-insights="accept-invitation"
              className="button primary"
              disabled={
                !inviteInfo ||
                !!inviteError ||
                busy ||
                !me.identities.some(
                  (i) =>
                    i.kind === (inviteInfo.wallet ? "ethereum" : "email") &&
                    i.value.toLowerCase() ===
                      (
                        inviteInfo.wallet ||
                        inviteInfo.email ||
                        ""
                      ).toLowerCase(),
                )
              }
              onClick={() =>
                void action(async () => {
                  const r = await api("invites/accept", "POST", {
                    token: inviteToken,
                  });
                  await loadMe();
                  setWorkspace(r.workspaceId);
                  setInviteToken("");
                  window.history.replaceState(null, "", "/");
                  notify("You joined the workspace.");
                })
              }
            >
              Accept invitation
            </button>
            <button
              data-insights="dismiss"
              className="text-button"
              onClick={() => setInviteToken("")}
            >
              Dismiss
            </button>
          </div>
        )}
        <main className="content">
          {loadedCount !== null && !snapshot.records.length ? (
            <section
              className="panel record-loading"
              aria-busy="true"
              aria-label="Loading workspace records"
            >
              <LoaderCircle className="spin" size={24} />
              <div>
                <h2>Loading records…</h2>
                <p className="muted">
                  Fetching your workspace records and relationships. Counts
                  appear when loading is complete.
                </p>
              </div>
            </section>
          ) : page === "today" ? (
            <>
              <div className="page-heading">
                <div>
                  <span className="eyebrow">
                    {new Date()
                      .toLocaleDateString(undefined, {
                        weekday: "long",
                        month: "long",
                        day: "numeric",
                      })
                      .toUpperCase()}
                  </span>
                  <h1>Today</h1>
                  <p>
                    {followupOptions.assignment === "mine"
                      ? "Assigned to you"
                      : "All accessible work"}{" "}
                    · {followupOptions.daysAhead}-day look-ahead ·{" "}
                    {followupOptions.timeZone}. Uses your daily follow-up
                    settings for this workspace.
                  </p>
                </div>
                {canEdit && (
                  <button
                    data-insights="new-opportunity"
                    className="button primary"
                    onClick={() => setEditing({ kind: "opportunities" })}
                  >
                    <Plus size={18} />
                    New opportunity
                  </button>
                )}
              </div>
              <div className="metrics">
                <Metric
                  label="Active opportunities"
                  value={String(activeOpps.length)}
                  detail="Conversations moving forward"
                  icon={TrendingUp}
                />
                <Metric
                  label="Follow-ups"
                  value={String(due.length)}
                  detail={
                    due.length
                      ? "Ready for your attention"
                      : "You’re all caught up"
                  }
                  icon={Clock3}
                />
                <Metric
                  label="People in your network"
                  value={String(
                    records.filter((r) => r.kind === "people").length,
                  )}
                  detail="Relationships worth keeping close"
                  icon={Users}
                />
              </div>
              <div className="dashboard-grid">
                <section className="panel">
                  <div className="section-heading">
                    <h2>
                      Follow-ups <span className="count">{due.length}</span>
                    </h2>
                    <button
                      data-insights="all-tasks"
                      className="text-button"
                      onClick={() => nav("tasks")}
                    >
                      All tasks <ArrowRight size={15} />
                    </button>
                  </div>
                  {due.length ? (
                    <div className="task-list">
                      {due.slice(0, 8).map((r) => (
                        <div className="task-row" key={r.id}>
                          <button
                            type="button"
                            className="task-open"
                            onClick={() =>
                              setEditing({ kind: r.kind, record: r })
                            }
                          >
                            <span className="task-ring" />
                            <span>
                              <strong>
                                {r.kind === "opportunities"
                                  ? r.data.nextAction
                                  : r.data.name}
                              </strong>
                              <small>
                                {r.kind === "opportunities"
                                  ? r.data.name
                                  : ownerOf(r.data.ownerId)}
                              </small>
                            </span>
                          </button>
                          {canEdit ? (
                            <QuickActions
                              record={r}
                              disabled={busy}
                              onChange={(patch) => quickUpdate(r, patch)}
                            />
                          ) : (
                            <span className="due">
                              {dateLabel(r.data.dueDate)}
                            </span>
                          )}
                        </div>
                      ))}
                    </div>
                  ) : (
                    <Empty
                      title="Room to move forward"
                      text="Add a task or an opportunity with a next step. Your due follow-ups will appear here."
                      action={
                        canEdit
                          ? () => setEditing({ kind: "tasks" })
                          : undefined
                      }
                      label="Add a task"
                    />
                  )}
                </section>
                <section className="panel pipeline-summary">
                  <div className="section-heading">
                    <h2>Pipeline pulse</h2>
                    <TrendingUp size={18} />
                  </div>
                  {stages
                    .filter((s) => !["Won", "Lost"].includes(s))
                    .map((s, i) => {
                      const count = activeOpps.filter(
                        (r) => r.data.stage === s,
                      ).length;
                      return (
                        <div key={s} className="pulse-row">
                          <div>
                            <span className={"stage-dot s" + i} />
                            {s}
                            <strong>{count}</strong>
                          </div>
                          <div className="bar-track">
                            <span
                              style={{
                                width: `${activeOpps.length ? (count / activeOpps.length) * 100 : 0}%`,
                              }}
                            />
                          </div>
                        </div>
                      );
                    })}
                  <button
                    data-insights="open-opportunities"
                    className="text-button"
                    onClick={() => nav("opportunities")}
                  >
                    Open opportunities <ArrowRight size={15} />
                  </button>
                </section>
              </div>
              <section className="panel activity-panel">
                <div className="section-heading">
                  <h2>Recent activity</h2>
                  <span className="small">Across this workspace</span>
                </div>
                {snapshot.audit.length ? (
                  snapshot.audit.slice(0, 6).map((a) => (
                    <div className="activity-row" key={a.id}>
                      <span className="avatar small-avatar">
                        {initials(a.actor)}
                      </span>
                      <div>
                        <strong>{a.actor}</strong> {a.action.toLowerCase()}{" "}
                        {a.detail.name && <b>{a.detail.name}</b>}
                      </div>
                      <time>{new Date(a.created_at).toLocaleDateString()}</time>
                    </div>
                  ))
                ) : (
                  <div className="quiet-empty">
                    {snapshot.role === "owner"
                      ? "No recent activity."
                      : "Open a record to see activity for work you can access."}
                  </div>
                )}
              </section>
            </>
          ) : page === "reports" ? (
            <>
              <div className="page-heading">
                <div>
                  <h1>Reports</h1>
                  <p>Pipeline, activity, and follow-up summary.</p>
                </div>
                <button
                  data-insights="export-workspace"
                  className="button"
                  onClick={exportData}
                >
                  <ArrowDownToLine size={17} />
                  Export workspace
                </button>
              </div>
              <div className="metrics">
                <Metric
                  label="Next-step coverage"
                  value={`${activeOpps.length ? Math.round((activeOpps.filter((r) => r.data.ownerId && r.data.nextAction && r.data.dueDate).length / activeOpps.length) * 100) : 0}%`}
                  detail="Active opportunities with a clear next step"
                  icon={CheckCheck}
                />
                <Metric
                  label="Won opportunities"
                  value={String(
                    records.filter(
                      (r) =>
                        r.kind === "opportunities" && r.data.stage === "Won",
                    ).length,
                  )}
                  detail="Completed commercial and partner outcomes"
                  icon={TrendingUp}
                />
                <Metric
                  label="Overdue follow-ups"
                  value={String(
                    due.filter((r) => r.data.dueDate < today()).length,
                  )}
                  detail="Open tasks and active opportunities"
                  icon={Clock3}
                />
              </div>
              <section className="panel">
                <div className="section-heading">
                  <h2>Opportunity breakdown</h2>
                  <span className="small">Amounts grouped by currency</span>
                </div>
                <div className="table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th>Stage</th>
                        <th>Opportunities</th>
                        {reportCurrencies.map((c) => (
                          <th key={c}>{c}</th>
                        ))}
                        <th>Avg. days in stage</th>
                      </tr>
                    </thead>
                    <tbody>
                      {stages.map((stage) => {
                        const rows = records.filter(
                          (r) =>
                            r.kind === "opportunities" &&
                            r.data.stage === stage,
                        );
                        return (
                          <tr key={stage}>
                            <td>
                              <span className="badge">{stage}</span>
                            </td>
                            <td>{rows.length}</td>
                            {reportCurrencies.map((c) => (
                              <td key={c}>
                                {money(
                                  sumAmounts(
                                    rows
                                      .filter((r) => r.data.currency === c)
                                      .map((r) => r.data.value),
                                  ),
                                  c,
                                )}
                              </td>
                            ))}
                            <td>
                              {rows.length
                                ? Math.floor(
                                    rows.reduce(
                                      (sum, r) =>
                                        sum +
                                        (Date.now() -
                                          new Date(
                                            r.stage_changed_at || r.created_at,
                                          ).getTime()) /
                                          86400000,
                                      0,
                                    ) / rows.length,
                                  )
                                : "—"}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </section>
              <p className="small footnote">
                Amounts are entered estimates, not accounting balances.
                Different currencies are never combined.
              </p>
            </>
          ) : page === "settings" ? (
            <>
              <div className="page-heading">
                <div>
                  <h1>Settings</h1>
                  <p>Account, workspace, and team access.</p>
                </div>
              </div>
              {!demo && (
                <BackupIdentity
                  identities={me.identities}
                  onLink={() => setLinking(true)}
                />
              )}
              <div className="settings-grid">
                <section className="panel">
                  <div className="section-heading">
                    <h2>Your identity</h2>
                    <ShieldCheck size={19} />
                  </div>
                  <form
                    className="settings-form"
                    onSubmit={(e) => {
                      e.preventDefault();
                      const name = new FormData(e.currentTarget).get("name");
                      void action(async () => {
                        if (demo)
                          setMe({
                            ...me,
                            user: { ...me.user, name: String(name) },
                          });
                        else {
                          await api("me", "PATCH", { name });
                          await loadMe();
                        }
                        notify("Name updated.");
                      });
                    }}
                  >
                    <label>
                      Display name
                      <input
                        name="name"
                        key={me.user.name}
                        disabled={busy}
                        defaultValue={me.user.name}
                        required
                        maxLength={80}
                      />
                    </label>
                    <button
                      data-insights="save-name"
                      className="button"
                      disabled={busy}
                    >
                      Save name
                    </button>
                  </form>
                  <div className="identity-list">
                    {me.identities.map((i) => (
                      <div key={i.value} className="identity-row">
                        {i.kind === "email" ? (
                          <Mail size={18} />
                        ) : (
                          <Wallet size={18} />
                        )}
                        <span>{i.value}</span>
                        <span className="verified">
                          <Check size={13} />
                          Verified
                        </span>
                      </div>
                    ))}
                  </div>
                  <div className="panel-pad">
                    <button
                      data-insights="link-email-or-wallet"
                      className="button"
                      disabled={demo}
                      onClick={() => setLinking(true)}
                    >
                      <Plus size={16} />
                      Link email or wallet
                    </button>
                    <p className="small">
                      Each identity belongs to one account. Linking requires
                      proof of ownership. Contact wallet fields do not grant
                      account access.
                    </p>
                  </div>
                </section>
                <section className="panel">
                  <div className="section-heading">
                    <h2>Workspace</h2>
                    <FolderOpen size={19} />
                  </div>
                  <form
                    className="settings-form"
                    onSubmit={(e) => {
                      e.preventDefault();
                      const name = String(
                        new FormData(e.currentTarget).get("name"),
                      );
                      void action(async () => {
                        if (demo)
                          setMe({
                            ...me,
                            workspaces: [{ ...me.workspaces[0], name }],
                          });
                        else {
                          await api("workspaces/" + workspace, "PATCH", {
                            name,
                          });
                          await loadMe();
                        }
                        notify("Workspace renamed.");
                      });
                    }}
                  >
                    <label>
                      Workspace name
                      <input
                        name="name"
                        key={
                          workspace +
                          me.workspaces.find((w) => w.id === workspace)?.name
                        }
                        defaultValue={
                          me.workspaces.find((w) => w.id === workspace)?.name
                        }
                        required
                        maxLength={100}
                        disabled={busy || snapshot.role !== "owner"}
                      />
                    </label>
                    <button
                      data-insights="save-workspace"
                      className="button"
                      disabled={busy || snapshot.role !== "owner"}
                    >
                      Save workspace
                    </button>
                  </form>
                  <div className="panel-pad button-stack">
                    <button
                      data-insights="export-all-workspace-data"
                      className="button"
                      onClick={exportData}
                    >
                      <ArrowDownToLine size={17} />
                      Export all workspace data
                    </button>
                    <button
                      data-insights="create-another-workspace"
                      className="button"
                      disabled={demo}
                      onClick={() => setCreatingWorkspace(true)}
                    >
                      <Plus size={17} />
                      Create another workspace
                    </button>
                  </div>
                  {snapshot.role === "owner" && !demo && (
                    <WorkspaceActions
                      key={workspace}
                      workspace={workspace}
                      workspaces={me.workspaces}
                      onChanged={async (id) => {
                        await loadMe();
                        if (id) setWorkspace(id);
                        notify("Workspace updated.");
                      }}
                    />
                  )}
                </section>
                <ConnectionsAndPermissions
                  features={me.features}
                  snapshot={snapshot}
                />
                <DigestSettings
                  workspaces={me.workspaces}
                  identities={me.identities}
                  demo={demo}
                  onLink={() => setLinking(true)}
                />
                <section className="panel full-span">
                  <div className="section-heading">
                    <h2>
                      Team members{" "}
                      <span className="count">{snapshot.members.length}</span>
                    </h2>
                    <span className="small">
                      Owners manage access · Editors update records · Viewers
                      read
                    </span>
                  </div>
                  {snapshot.members.map((m) => (
                    <div className="member-row" key={m.id}>
                      <span className="avatar small-avatar">
                        {initials(m.name)}
                      </span>
                      <strong>
                        {m.name}
                        {m.id === me.user.id ? " (you)" : ""}
                      </strong>
                      {m.role === "owner" || snapshot.role !== "owner" ? (
                        <span className="badge">{m.role}</span>
                      ) : (
                        <select
                          aria-label={`Role for ${m.name}`}
                          value={m.role}
                          disabled={busy || demo}
                          onChange={(e) => {
                            const role = e.target.value;
                            if (
                              role === "remove" &&
                              !window.confirm(
                                `Remove ${m.name} from this workspace?`,
                              )
                            )
                              return;
                            void action(async () => {
                              await api(
                                "workspaces/" + workspace + "/members",
                                "PATCH",
                                { userId: m.id, role },
                              );
                              await refresh();
                              notify("Member access updated.");
                            });
                          }}
                        >
                          <option value="editor">Editor</option>
                          <option value="viewer">Viewer</option>
                          <option value="remove">Remove access</option>
                        </select>
                      )}
                      {snapshot.role === "owner" &&
                        m.role !== "owner" &&
                        !demo && (
                          <MemberAccess
                            key={m.id + JSON.stringify(m.scope_ids)}
                            workspace={workspace}
                            member={m}
                            records={records}
                            onChanged={refresh}
                          />
                        )}
                    </div>
                  ))}
                  {snapshot.role === "owner" && !demo && (
                    <AccessInspector
                      workspace={workspace}
                      revision={JSON.stringify([
                        snapshot.members,
                        records.map((r) => [r.id, r.version]),
                      ])}
                    />
                  )}
                  {snapshot.role === "owner" && (
                    <form
                      className="invite-form"
                      onSubmit={(e) => {
                        e.preventDefault();
                        const values = new FormData(e.currentTarget);
                        void action(() =>
                          createInvitation(
                            String(values.get("email")),
                            String(values.get("role")),
                            inviteScope,
                            inviteKind,
                          ),
                        );
                      }}
                    >
                      <label>
                        Invitation method
                        <select
                          aria-label="Invitation method"
                          value={inviteKind}
                          onChange={(e) =>
                            setInviteKind(e.target.value as "email" | "wallet")
                          }
                          disabled={busy || demo}
                        >
                          <option value="email">Email</option>
                          <option value="wallet">Ethereum wallet</option>
                        </select>
                      </label>
                      <label>
                        {inviteKind === "email"
                          ? "Invite by verified email"
                          : "Invite by wallet address"}
                        <input
                          key={inviteKind}
                          name="email"
                          required
                          type={inviteKind === "email" ? "email" : "text"}
                          maxLength={inviteKind === "email" ? 254 : 42}
                          placeholder={
                            inviteKind === "email"
                              ? "teammate@company.com"
                              : "0x…"
                          }
                          disabled={demo}
                        />
                      </label>
                      <label>
                        Role
                        <select
                          aria-label="Role"
                          data-insights="role"
                          name="role"
                        >
                          <option value="editor">Editor</option>
                          <option value="viewer">Viewer</option>
                        </select>
                      </label>
                      <ScopePicker
                        records={records}
                        value={inviteScope}
                        onChange={setInviteScope}
                        disabled={busy || demo}
                      />
                      <button
                        data-insights="create-invite-link"
                        className="button primary"
                        disabled={busy || demo || inviteScope?.length === 0}
                      >
                        <Plus size={17} />
                        Create invite link
                      </button>
                    </form>
                  )}
                  {snapshot.role === "owner" && (
                    <InviteManager
                      key={workspace}
                      workspace={workspace}
                      demo={demo}
                      revision={inviteRevision}
                      onInvite={createInvitation}
                      onChanged={(revoked) => {
                        if (revoked) {
                          setInviteUrl("");
                          notify("Invitation revoked.");
                        }
                        void refresh().catch((e) => setError(e.message));
                      }}
                    />
                  )}
                  {inviteUrl && (
                    <div className="panel-pad">
                      <label>
                        Invitation link · expires in seven days
                        <input
                          readOnly
                          value={inviteUrl}
                          onFocus={(e) => e.target.select()}
                        />
                      </label>
                      <p className="small">
                        Only the recipient’s verified email or matching wallet
                        can accept this invitation. Share this link directly
                        with them.
                      </p>
                    </div>
                  )}
                </section>
              </div>
            </>
          ) : (
            <>
              <div className="page-heading">
                <div>
                  <h1>
                    {labels[page]}
                    <span className="heading-count">
                      {loadedCount !== null
                        ? "Loading…"
                        : (filter === "archived"
                            ? snapshot.records.filter((r) => !!r.archived_at)
                            : records
                          ).filter((r) => r.kind === page).length}
                    </span>
                  </h1>
                  <p>
                    {
                      (
                        {
                          people: "Contact details and relationships.",
                          organizations:
                            "Organization details and related records.",
                          opportunities:
                            "Track opportunities, stages, and follow-ups.",
                          projects:
                            "Projects and related contacts, tasks, and notes.",
                          tasks: "Assigned work and due dates.",
                          notes: "Notes linked to your records.",
                        } as Record<string, string>
                      )[page]
                    }
                  </p>
                </div>
                {canEdit && (
                  <button
                    className="button primary"
                    onClick={() => setEditing({ kind: page as Kind })}
                  >
                    <Plus size={18} />
                    Add{" "}
                    {page === "people"
                      ? "person"
                      : page === "opportunities"
                        ? "opportunity"
                        : page.slice(0, -1)}
                  </button>
                )}
              </div>
              <div className="toolbar">
                <div className="search">
                  <Search size={17} />
                  <input
                    aria-label="Search records"
                    placeholder={`Search ${labels[page].toLowerCase()}…`}
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                  />
                </div>
                <select
                  data-insights="filter-records"
                  aria-label="Filter records"
                  value={filter}
                  onChange={(e) => setFilter(e.target.value)}
                >
                  <option value="all">Active records</option>
                  <option value="archived">Archived</option>
                  <option value="mine">Assigned to me</option>
                  {page === "people" && (
                    <>
                      <option value="promising">Promising fit</option>
                      <option value="verified">Fully verified</option>
                      <option value="research">Verification incomplete</option>
                    </>
                  )}
                  {["tasks", "opportunities"].includes(page) && (
                    <option value="due">Follow-ups due</option>
                  )}
                </select>
                {["people", "organizations"].includes(page) && <>
                  <select
                    aria-label="Contact availability"
                    value={contactAvailability}
                    onChange={(e) => setContactAvailability(normalizeContactAvailability(e.target.value))}
                  >
                    <option value="all">Contact info: all</option>
                    <optgroup label="Has information">
                      {Object.entries(contactFields).map(([field, label]) => (
                        <option key={field} value={`has:${field}`}>Has {label}</option>
                      ))}
                    </optgroup>
                    <optgroup label="Missing information">
                      {Object.entries(contactFields).map(([field, label]) => (
                        <option key={field} value={`missing:${field}`}>
                          {field === "any" ? "No contact info" : field === "social" ? "No social profiles" : `Missing ${label}`}
                        </option>
                      ))}
                    </optgroup>
                  </select>
                  <select aria-label="Standing tier" value={standingTier} onChange={(e) => setStandingTier(e.target.value)}>
                    <option value="all">All standing tiers</option><option value="A">A · Leading / high visibility</option><option value="B">B · Established / institutional</option><option value="C">C · Active / developing evidence</option><option value="P">P · Separate platform route</option><option value="U">U · Insufficient evidence</option><option value="none">Not assessed</option>
                  </select>
                  <select aria-label="Sort investor research" value={standingSort} onChange={(e) => setStandingSort(e.target.value)}>
                    <option value="default">Default order</option><option value="standing">Organization standing</option><option value="confidence">Evidence confidence</option><option value="queue">Review queue</option><option value="name">Name</option>
                  </select>
                </>}
                {savedViews.some((v) => v.page === page) && (
                  <select
                    data-insights="saved-views"
                    aria-label="Saved views"
                    value=""
                    onChange={(e) => {
                      const v = savedViews.find(
                        (v) => v.name === e.target.value && v.page === page,
                      );
                      if (v) {
                        setSearch(v.search);
                        setFilter(v.filter);
                        setContactAvailability(normalizeContactAvailability(v.contactAvailability));
                        setStandingTier(v.standingTier || "all");
                        setStandingSort(v.standingSort || "default");
                        setBoard(v.board);
                      }
                    }}
                  >
                    <option value="">Saved views</option>
                    {savedViews
                      .filter((v) => v.page === page)
                      .map((v) => (
                        <option key={v.name} value={v.name}>
                          {v.name}
                        </option>
                      ))}
                  </select>
                )}
                <button
                  data-insights="save-view"
                  className="button subtle"
                  onClick={saveView}
                >
                  Save view
                </button>
                {savedViews.length > 0 && !demo && (
                  <button
                    className="button subtle"
                    onClick={() => {
                      const name = window.prompt(
                        "Name of saved view to delete",
                      );
                      if (name)
                        void action(async () => {
                          await api("me/views", "DELETE", {
                            workspaceId: workspace,
                            name,
                          });
                          const legacy = legacyViews().filter(
                            (v) => v.name !== name,
                          );
                          try {
                            localStorage.setItem(
                              `crm-views:${me?.user.id}:${workspace}`,
                              JSON.stringify(legacy),
                            );
                          } catch {}
                          setSavedViews(
                            combineViews(
                              await api("me/views?workspace=" + workspace),
                              legacy,
                            ),
                          );
                          notify("Saved view deleted.");
                        });
                    }}
                  >
                    Delete saved view
                  </button>
                )}
                <div className="toolbar-spacer" />
                {page === "opportunities" && (
                  <div className="toggle">
                    <button
                      title="Board view"
                      className={board ? "selected" : ""}
                      onClick={() => setBoard(true)}
                    >
                      <LayoutGrid size={17} />
                    </button>
                    <button
                      title="Table view"
                      className={!board ? "selected" : ""}
                      onClick={() => setBoard(false)}
                    >
                      <List size={17} />
                    </button>
                  </div>
                )}
                {["people", "organizations"].includes(page) &&
                  canEdit &&
                  !snapshot.limited && (
                    <button
                      data-insights="import-csv"
                      className="button subtle"
                      onClick={() => setImporting(true)}
                    >
                      Import CSV
                    </button>
                  )}
                {page === "people" && snapshot.role === "owner" && !demo && <button className="button subtle" onClick={() => setContactImport(true)}>Review contact file</button>}
                {page === "organizations" && snapshot.role === "owner" && !demo && <button className="button subtle" onClick={() => setStandingImport(true)}>Review standing file</button>}
                <button
                  className="button subtle"
                  title="Export this view as CSV"
                  onClick={() =>
                    download(
                      Papa.unparse(
                        visible.map((r) => { const a = standingFor(r, records)?.assessment; return { id: r.id, ...r.data, contactMethods: r.data.contactMethods ? JSON.stringify(r.data.contactMethods) : "", publicContacts: r.data.publicContacts ? JSON.stringify(r.data.publicContacts) : "", organizationStanding: a ? JSON.stringify(a) : "", standingTier: a?.tier || "", standingConfidence: a?.confidence || "", standingReviewQueue: a?.reviewQueue || "" }; }),
                        { escapeFormulae: true },
                      ),
                      `bittrees-${page}.csv`,
                      "text/csv",
                    )
                  }
                >
                  <ArrowDownToLine size={17} />
                  <span className="hide-mobile">Export</span>
                </button>
              </div>
              {contactFilterActive && loadedCount === null && (
                <p className="muted small" role="status">
                  {visible.length.toLocaleString()} matching {visible.length === 1 ? "record" : "records"}
                </p>
              )}
              {contactImport && page === "people" && snapshot.role === "owner" && !demo && <ContactResearchImport key={workspace} workspace={workspace} api={api} onClose={() => setContactImport(false)} onSaved={async (message) => { await refresh(); setContactImport(false); notify(message); }} />}
              {standingImport && page === "organizations" && snapshot.role === "owner" && !demo && <StandingImport key={workspace} workspace={workspace} api={api} onClose={() => setStandingImport(false)} onSaved={async (message) => { await refresh(); setStandingImport(false); notify(message); }} />}
              {page === "opportunities" && board && filter !== "archived" ? (
                <div className="board">
                  {stages.map((stage, i) => {
                    const rows = visible.filter((r) => r.data.stage === stage);
                    return (
                      <section className="board-column" key={stage}>
                        <div className="column-heading">
                          <span className={"stage-dot s" + i} />
                          <h2>{stage}</h2>
                          <span className="count">{rows.length}</span>
                        </div>
                        {rows.map((r) => (
                          <article className="opportunity-card" key={r.id}>
                            <button
                              type="button"
                              className="card-open"
                              onClick={() =>
                                setEditing({ kind: r.kind, record: r })
                              }
                            >
                              <span className="card-category">
                                {r.data.category || "Opportunity"}
                              </span>
                              <h3>{r.data.name}</h3>
                              <p>
                                {r.data.organizationId
                                  ? nameOf(r.data.organizationId)
                                  : "No organization linked"}
                              </p>
                              {Number(r.data.value) > 0 && (
                                <strong className="card-value">
                                  {money(r.data.value, r.data.currency)}
                                </strong>
                              )}
                              <div className="card-next">
                                <ArrowRight size={13} />
                                {r.data.nextAction || "No next step"}
                              </div>
                              <div className="card-footer">
                                <span
                                  className={
                                    r.data.dueDate &&
                                    r.data.dueDate < today() &&
                                    !["Won", "Lost"].includes(r.data.stage)
                                      ? "due overdue"
                                      : "due"
                                  }
                                >
                                  <Clock3 size={12} />
                                  {dateLabel(r.data.dueDate)}
                                </span>
                                <span
                                  title={ownerOf(r.data.ownerId)}
                                  className="avatar mini-avatar"
                                >
                                  {initials(ownerOf(r.data.ownerId))}
                                </span>
                              </div>
                            </button>
                            {canEdit && (
                              <QuickActions
                                record={r}
                                disabled={busy}
                                onChange={(patch) => quickUpdate(r, patch)}
                              />
                            )}
                          </article>
                        ))}
                        {!rows.length && (
                          <div className="column-empty">No opportunities</div>
                        )}
                        {canEdit && (
                          <button
                            data-insights="add-opportunity"
                            className="column-add"
                            aria-label={`Add opportunity in ${stage}`}
                            onClick={() =>
                              setEditing({
                                kind: "opportunities",
                                record: undefined,
                                stage,
                              })
                            }
                          >
                            <Plus size={14} />
                            Add opportunity
                          </button>
                        )}
                      </section>
                    );
                  })}
                </div>
              ) : visible.length ? (
                <section className="panel table-wrap records-panel">
                  <table className="records-table" role="table">
                    <thead role="rowgroup">
                      <tr role="row">
                        <th scope="col" role="columnheader">
                          Name
                        </th>
                        <th scope="col" role="columnheader">
                          {page === "people"
                            ? "Contact"
                            : page === "tasks"
                              ? "Status"
                              : page === "notes"
                                ? "Context"
                                : page === "opportunities"
                                  ? "Stage"
                                  : "Type"}
                        </th>
                        <th scope="col" role="columnheader">
                          {page === "people"
                            ? "Organization"
                            : "Related project"}
                        </th>
                        <th scope="col" role="columnheader">
                          Owner
                        </th>
                        <th scope="col" role="columnheader">
                          {["tasks", "opportunities"].includes(page)
                            ? "Due date"
                            : "Updated"}
                        </th>
                        <th scope="col" role="columnheader">
                          <span className="sr-only">Actions</span>
                        </th>
                      </tr>
                    </thead>
                    <tbody role="rowgroup">
                      {visible.map((r) => (
                        <tr role="row" key={r.id}>
                          <td
                            role="cell"
                            className="record-identity"
                            data-label="Name"
                          >
                            <button
                              className="record-link"
                              onClick={() =>
                                setEditing({ kind: r.kind, record: r })
                              }
                            >
                              <span className="avatar">
                                {initials(r.data.name)}
                              </span>
                              <span>
                                <strong>{r.data.name}</strong>
                                {r.kind === "people" && r.data.investorFit && (
                                  <small>
                                    {r.data.investorFit} ·{" "}
                                    {r.data.investorVerification ||
                                      "Incomplete"}
                                  </small>
                                )}
                                {standingFor(r, records) && <small>{r.kind === "people" ? "Organization standing" : "Standing"}: {standingFor(r, records)!.assessment.tier} · {standingFor(r, records)!.assessment.confidence} confidence · provisional</small>}
                                {r.data.title && <small>{r.data.title}</small>}
                              </span>
                            </button>
                          </td>
                          <td
                            role="cell"
                            data-label={
                              page === "tasks"
                                ? "Status"
                                : page === "opportunities"
                                  ? "Stage"
                                  : page === "people"
                                    ? "Contact"
                                    : page === "notes"
                                      ? "Context"
                                      : "Type"
                            }
                          >
                            {page === "tasks" ? (
                              <span
                                className={
                                  "badge " +
                                  (r.data.status === "Done" ? "success" : "")
                                }
                              >
                                {r.data.status}
                              </span>
                            ) : page === "opportunities" ? (
                              <span className="badge">{r.data.stage}</span>
                            ) : page === "people" ? (
                              <div className="record-contact">
                                {r.data.email ? (
                                  <a href={`mailto:${r.data.email}`}>
                                    {r.data.email}
                                  </a>
                                ) : (
                                  <span className="muted">
                                    Email not provided
                                  </span>
                                )}
                                {r.data.website && (
                                  <a
                                    href={r.data.website}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                  >
                                    View public profile
                                  </a>
                                )}
                              </div>
                            ) : page === "notes" ? (
                              <span className="truncate">
                                {r.data.description || "—"}
                              </span>
                            ) : (
                              r.data.category || "—"
                            )}
                          </td>
                          <td
                            role="cell"
                            data-label={
                              page === "people"
                                ? "Organization"
                                : "Related project"
                            }
                          >
                            {(() => {
                              const linked = records.find(
                                (item) =>
                                  item.id ===
                                  (page === "people"
                                    ? r.data.organizationId
                                    : r.data.projectId),
                              );
                              return linked ? (
                                <button
                                  type="button"
                                  className="text-button record-relation"
                                  onClick={() =>
                                    setEditing({
                                      kind: linked.kind,
                                      record: linked,
                                    })
                                  }
                                >
                                  {linked.data.name}
                                </button>
                              ) : (
                                nameOf(
                                  page === "people"
                                    ? r.data.organizationId
                                    : r.data.projectId,
                                )
                              );
                            })()}
                          </td>
                          <td role="cell" data-label="Owner">
                            <span className="owner-cell">
                              <span className="avatar mini-avatar">
                                {initials(ownerOf(r.data.ownerId))}
                              </span>
                              {ownerOf(r.data.ownerId)}
                            </span>
                          </td>
                          <td
                            role="cell"
                            data-label={
                              ["tasks", "opportunities"].includes(page)
                                ? "Due date"
                                : "Updated"
                            }
                          >
                            {["tasks", "opportunities"].includes(page) ? (
                              <span
                                className={
                                  r.data.dueDate < today() &&
                                  r.data.dueDate &&
                                  r.data.status !== "Done" &&
                                  !["Won", "Lost"].includes(r.data.stage)
                                    ? "due overdue"
                                    : "due"
                                }
                              >
                                {dateLabel(r.data.dueDate)}
                              </span>
                            ) : (
                              new Date(r.updated_at).toLocaleDateString(
                                undefined,
                                { month: "short", day: "numeric" },
                              )
                            )}
                          </td>
                          <td
                            role="cell"
                            className="record-actions"
                            data-label="Actions"
                          >
                            {canEdit &&
                              ["tasks", "opportunities"].includes(r.kind) && (
                                <QuickActions
                                  record={r}
                                  disabled={busy || !!r.archived_at}
                                  onChange={(patch) => quickUpdate(r, patch)}
                                />
                              )}
                            <button
                              className="icon-button"
                              title={`Open ${r.data.name}`}
                              onClick={() =>
                                setEditing({ kind: r.kind, record: r })
                              }
                            >
                              <ArrowUpRight size={16} />
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </section>
              ) : (
                <section className="panel">
                  <Empty
                    title={
                      search || filter !== "all" || contactFilterActive
                        ? "No matching records"
                        : `A fresh start for ${labels[page].toLowerCase()}`
                    }
                    text={
                      search || filter !== "all" || contactFilterActive
                        ? "Try another search or change your filter."
                        : "No records yet. Add a record to get started."
                    }
                    action={
                      canEdit
                        ? () => setEditing({ kind: page as Kind })
                        : undefined
                    }
                    label={contactFilterActive ? "Add record" : "Add your first record"}
                  />
                </section>
              )}
            </>
          )}
        </main>
        <footer className="app-footer">
          <Sprout size={13} /> Bittrees CRM{" "}
          <a
            data-insights="navigate-githubcom/bittrees-technology/crm"
            href="https://github.com/Bittrees-Technology/crm"
            target="_blank"
            rel="noreferrer"
          >
            MIT license <ArrowUpRight size={12} />
          </a>
        </footer>
      </div>
      {editing && (
        <RecordEditor
          key={editing.record?.id || editing.kind}
          workspace={workspace}
          demo={demo}
          kind={editing.kind}
          initialStage={editing.stage}
          record={editing.record}
          records={snapshot.records}
          members={snapshot.members}
          userId={me.user.id}
          savedTypes={me.opportunityTypes || []}
          canEdit={canEdit}
          busy={busy}
          error={error}
          onClose={() => {
            setEditing(null);
            setError("");
          }}
          isOwner={snapshot.role === "owner"}
          onSave={(d, fields, operationId) => {
            if (!editing.record?.archived_at)
              return save(editing.kind, d, editing.record, fields, operationId);
          }}
          onOpen={(record) => setEditing({ kind: record.kind, record })}
          onDelete={editing.record ? () => remove(editing.record!) : undefined}
        />
      )}
      {linking && (
        <Modal
          title="Link a verified identity"
          onClose={() => setLinking(false)}
        >
          <Auth
            link
            initialEmail={inviteInfo?.email || ""}
            onSuccess={async () => {
              await loadMe();
              await refresh();
              setLinking(false);
              notify(
                "Verified sign-in methods updated. You can use either method.",
              );
            }}
          />
        </Modal>
      )}
      {importing && (
        <Importer
          kind={page === "organizations" ? "organizations" : "people"}
          existing={snapshot.records}
          busy={busy}
          error={error}
          onClose={() => {
            setImporting(false);
            setError("");
          }}
          onImport={(rows) =>
            void action(async () => {
              if (demo) {
                setSnapshot((s) => ({
                  ...s,
                  records: [
                    ...s.records,
                    ...rows.map((data) => ({
                      id: crypto.randomUUID(),
                      kind: page as Kind,
                      data,
                      version: 1,
                      created_at: new Date().toISOString(),
                      updated_at: new Date().toISOString(),
                    })),
                  ],
                }));
                notify(`${rows.length} demo records imported.`);
              } else {
                const r = await api(
                  "workspaces/" + workspace + "/import",
                  "POST",
                  { kind: page, rows },
                );
                await refresh();
                notify(
                  `${r.imported} imported; ${r.skipped} duplicates skipped.`,
                );
              }
              setImporting(false);
            })
          }
        />
      )}
      {reauth && (
        <Modal title="Your session expired" onClose={() => setReauth(false)}>
          <p className="panel-pad">
            Sign in again to continue. Your open edits stay here.
          </p>
          <Auth
            compact
            initialEmail={
              me.identities.find((i) => i.kind === "email")?.value || ""
            }
            onSuccess={async () => {
              await loadMe();
              await refresh();
              setReauth(false);
              notify("Signed in again. You can continue.");
            }}
          />
        </Modal>
      )}
      {creatingWorkspace && (
        <Modal
          title="Create workspace"
          onClose={() => setCreatingWorkspace(false)}
        >
          <form
            className="modal-body"
            onSubmit={(e) => {
              e.preventDefault();
              const name = new FormData(e.currentTarget).get("name");
              void action(async () => {
                const r = await api("workspaces", "POST", { name });
                await loadMe();
                setWorkspace(r.id);
                setCreatingWorkspace(false);
                notify("Workspace created.");
              });
            }}
          >
            <label>
              Workspace name
              <input
                name="name"
                required
                maxLength={100}
                placeholder="Your team or organization"
              />
            </label>
            <p className="small">
              Records and membership are separate for each workspace.
            </p>
            {error && (
              <div className="error" role="alert">
                {error}
              </div>
            )}
            <button
              data-insights="create-workspace"
              className="button primary"
              disabled={busy}
            >
              Create workspace
            </button>
          </form>
        </Modal>
      )}
    </div>
  );
}
function Metric({
  label,
  value,
  detail,
  icon: Icon,
}: {
  label: string;
  value: string;
  detail: string;
  icon: typeof Users;
}) {
  return (
    <section className="metric">
      <div>
        <span>{label}</span>
        <Icon size={18} />
      </div>
      <strong>{value}</strong>
      <small>{detail}</small>
    </section>
  );
}
function Empty({
  title,
  text,
  action,
  label,
}: {
  title: string;
  text: string;
  action?: () => void;
  label?: string;
}) {
  return (
    <div className="empty">
      <span className="empty-icon">
        <Sprout size={26} />
      </span>
      <h3>{title}</h3>
      <p>{text}</p>
      {action && (
        <button className="button" onClick={action}>
          <Plus size={16} />
          {label}
        </button>
      )}
    </div>
  );
}
function RecordEditor({
  isOwner,
  savedTypes,
  workspace,
  demo,
  kind,
  initialStage,
  record,
  records,
  members,
  userId,
  canEdit,
  busy,
  error,
  onClose,
  onSave,
  onDelete,
  onOpen,
}: {
  isOwner: boolean;
  savedTypes: string[];
  workspace: string;
  demo: boolean;
  kind: Kind;
  initialStage?: RecordData["stage"];
  record?: CrmRecord;
  records: CrmRecord[];
  members: Member[];
  userId: string;
  canEdit: boolean;
  busy: boolean;
  error: string;
  onClose: () => void;
  onSave: (
    data: RecordData,
    ownerFields?: OwnerRecordFields,
    operationId?: string,
  ) => void;
  onDelete?: () => void;
  onOpen?: (record: CrmRecord) => void;
}) {
  const [editingProfile, setEditingProfile] = useState(!record);
  const editable = canEdit && editingProfile && !record?.archived_at;
  const [operationId] = useState(() => crypto.randomUUID());
  const [data, setData] = useState<RecordData>(
    record?.data || {
      ...recordSchema.parse({
        name: "New record",
        ownerId: userId,
        stage: initialStage || "Introduction",
      }),
      name: "",
    },
  );
  const [visibility, setVisibility] = useState<string[] | null>(
    record?.visibility_ids ?? null,
  );
  const [privateDraft, setPrivateDraft] = useState("");
  const [privateOriginal, setPrivateOriginal] = useState({
    content: "",
    version: 0,
  });
  const [privateLoading, setPrivateLoading] = useState(
    !!record && isOwner && !demo,
  );
  const [privateError, setPrivateError] = useState("");
  const [privateRetry, setPrivateRetry] = useState(0);
  useEffect(() => {
    if (!record || !isOwner || demo) return;
    const controller = new AbortController();
    setPrivateLoading(true);
    setPrivateError("");
    fetch(`/api/workspaces/${workspace}/records/${record.id}/private-note`, {
      cache: "no-store",
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]),
    })
      .then(async (r) => {
        const body = await r.json();
        if (!r.ok)
          throw new Error(body.error || "Unable to load your private note.");
        return body;
      })
      .then((note) => {
        if (!controller.signal.aborted) {
          setPrivateOriginal(note);
          setPrivateDraft(note.content);
        }
      })
      .catch((e) => {
        if (!controller.signal.aborted) setPrivateError(e.message);
      })
      .finally(() => {
        if (!controller.signal.aborted) setPrivateLoading(false);
      });
    return () => controller.abort();
  }, [record, isOwner, demo, workspace, privateRetry]);
  const sharingDirty =
    JSON.stringify(visibility) !==
    JSON.stringify(record?.visibility_ids ?? null);
  const privateDirty = privateDraft !== privateOriginal.content;
  const [customType, setCustomType] = useState(false);
  const original = useRef(JSON.stringify(data));
  const dirty =
    editable &&
    (JSON.stringify(data) !== original.current || sharingDirty || privateDirty);
  function closeEditor() {
    if (busy) return;
    if (!dirty || window.confirm("Discard your unsaved changes?")) onClose();
  }
  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => {
      if (dirty) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
  const update = (key: keyof RecordData, v: string | number) =>
    setData((d) => ({ ...d, [key]: v }));
  const input = (
    key: keyof RecordData,
    label: string,
    type = "text",
    required = false,
  ) => (
    <label>
      {label}
      <input
        type={type}
        value={String(data[key])}
        required={required}
        maxLength={key === "description" ? 4000 : 200}
        onChange={(e) =>
          update(
            key,
            type === "number" ? Number(e.target.value) : e.target.value,
          )
        }
        min={type === "number" ? 0 : undefined}
        step={type === "number" ? "0.01" : undefined}
        max={type === "number" ? 1e12 : undefined}
      />
    </label>
  );
  const select = (
    key: keyof RecordData,
    label: string,
    options: { value: string; label: string }[],
    required = false,
  ) => (
    <label>
      {label}
      <select
        aria-label={label}
        value={String(data[key])}
        required={required}
        onChange={(e) => update(key, e.target.value)}
      >
        <option value="">Select…</option>
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </label>
  );
  const ref = (key: keyof RecordData, label: string, k: Kind) =>
    select(
      key,
      label,
      records
        .filter((r) => r.kind === k && r.id !== record?.id)
        .map((r) => ({
          value: r.id,
          label: r.data.name + (r.archived_at ? " (archived)" : ""),
        })),
    );
  return (
    <Modal
      title={
        record
          ? record.data.name
          : `New ${kind === "people" ? "person" : kind === "opportunities" ? "opportunity" : kind.slice(0, -1)}`
      }
      onClose={closeEditor}
      wide
    >
      <form
        className="record-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (!editable || busy) return;
          onSave(
            data,
            isOwner && !demo
              ? {
                  ...(sharingDirty ? { visibilityIds: visibility } : {}),
                  ...(privateDirty && !privateLoading && !privateError
                    ? {
                        privateNote: {
                          content: privateDraft,
                          version: privateOriginal.version,
                        },
                      }
                    : {}),
                }
              : undefined,
            operationId,
          );
        }}
      >
        <div className="record-body">
          {record && !editingProfile && (
            <>
              <div className="profile-toolbar">
                <span className="muted small">
                  {record.archived_at ? "Archived record" : "Record profile"}
                </span>
                {record.kind === "tasks" &&
                  isOwner &&
                  canEdit &&
                  !record.archived_at &&
                  record.data.ownerId === userId &&
                  record.data.projectId &&
                  record.data.status === "Open" &&
                  !record.data.category &&
                  !("supplierResearch" in record.data) &&
                  !("supplierPreparation" in record.data) && (
                    <button
                      type="button"
                      className="button"
                      disabled={busy}
                      onClick={() =>
                        onSave(
                          { ...record.data, category: "AI review" },
                          undefined,
                          operationId,
                        )
                      }
                    >
                      Mark for AI review
                    </button>
                  )}
                {canEdit && !record.archived_at && (
                  <button
                    type="button"
                    className="button"
                    onClick={() => setEditingProfile(true)}
                    disabled={busy}
                  >
                    Edit record
                  </button>
                )}
              </div>
              <RecordProfile
                record={record}
                records={records}
                members={members}
                onOpen={onOpen}
              />
              {record.kind === "people" && (
                <InvestorResearch
                  workspace={workspace}
                  recordId={record.id}
                  version={record.version}
                  data={record.data}
                  isOwner={isOwner}
                  demo={demo}
                />
              )}
            </>
          )}
          {editingProfile && (
            <fieldset disabled={!editable || busy} className="editor-fields">
              <section className="record-section">
                <h3>
                  {kind === "people"
                    ? "Contact details"
                    : kind === "organizations"
                      ? "Organization details"
                      : kind === "projects"
                        ? "Project details"
                        : kind === "tasks"
                          ? "Task details"
                          : kind === "notes"
                            ? "Note details"
                            : "Opportunity details"}
                </h3>
                <div className="form-grid">
                  {input(
                    "name",
                    kind === "tasks"
                      ? "Task"
                      : kind === "notes"
                        ? "Note title"
                        : "Name",
                    "text",
                    true,
                  )}
                  {kind === "people" && (
                    <>
                      {input("email", "Email address", "email")}
                      {input("title", "Role / title")}
                      {input("website", "Public profile", "url")}
                    </>
                  )}
                  {kind === "organizations" && (
                    <>
                      {input("email", "Email address", "email")}
                      {input("website", "Website", "url")}
                    </>
                  )}
                  {(kind === "people" || kind === "organizations") && (
                    <label>
                      {kind === "people"
                        ? "Investor / contact category"
                        : "Organization type"}
                      <input
                        list="investor-categories"
                        maxLength={200}
                        value={data.category}
                        onChange={(e) => update("category", e.target.value)}
                      />
                      <datalist id="investor-categories">
                        {[
                          ...new Set([
                            "Angel",
                            "Venture capital",
                            "Family office",
                            "Corporate investor",
                            "Accelerator",
                            "Fund of funds",
                            "Investor",
                            ...records
                              .filter((r) => r.kind === kind)
                              .map((r) => r.data.category)
                              .filter(Boolean),
                          ]),
                        ].map((category) => (
                          <option key={category} value={category} />
                        ))}
                      </datalist>
                    </label>
                  )}
                  {kind === "projects" && input("category", "Project type")}
                  {kind === "opportunities" && (
                    <>
                      <div>
                        {customType ? (
                          <label>
                            Custom opportunity type
                            <input
                              autoFocus
                              required
                              maxLength={200}
                              pattern=".*\S.*"
                              value={data.category}
                              onChange={(e) =>
                                update("category", e.target.value)
                              }
                              aria-describedby="custom-type-help"
                            />
                          </label>
                        ) : (
                          select(
                            "category",
                            "Opportunity type",
                            typeOptions(savedTypes, data.category).map(
                              (value) => ({
                                value,
                                label: value,
                              }),
                            ),
                          )
                        )}
                        {canEdit && (
                          <button
                            type="button"
                            className="text-button"
                            onClick={() => {
                              setCustomType(!customType);
                              update(
                                "category",
                                customType ? record?.data.category || "" : "",
                              );
                            }}
                          >
                            {customType
                              ? "Choose an existing type"
                              : "Create custom type"}
                          </button>
                        )}
                        {customType && (
                          <p id="custom-type-help" className="small">
                            Saved to your personal options when you save this
                            opportunity{demo ? " (this demo session only)" : ""}
                            .
                          </p>
                        )}
                      </div>
                      {select(
                        "stage",
                        "Stage",
                        stages.map((v) => ({ value: v, label: v })),
                        true,
                      )}
                      <label>
                        Estimated value
                        <input
                          type="text"
                          inputMode="decimal"
                          required
                          pattern={amountPattern}
                          maxLength={32}
                          value={String(data.value)}
                          onChange={(e) => update("value", e.target.value)}
                          aria-label="Estimated value"
                          aria-describedby="amount-help"
                        />
                        <span id="amount-help" className="small">
                          Up to 18 decimal places. Use a dot for decimals.
                        </span>
                      </label>
                      <label>
                        Currency
                        <select
                          value={data.currency}
                          required
                          onChange={(e) => update("currency", e.target.value)}
                        >
                          {currencyGroups.map((group) => (
                            <optgroup key={group.label} label={group.label}>
                              {group.options.map(([code, name]) => (
                                <option key={code} value={code}>
                                  {code} — {name}
                                </option>
                              ))}
                            </optgroup>
                          ))}
                        </select>
                      </label>

                      {input(
                        "nextAction",
                        "Next action",
                        "text",
                        !["Won", "Lost"].includes(data.stage),
                      )}
                      {input(
                        "dueDate",
                        "Next action due",
                        "date",
                        !["Won", "Lost"].includes(data.stage),
                      )}
                    </>
                  )}
                  {kind === "tasks" && (
                    <>
                      {select(
                        "status",
                        "Status",
                        ["Open", "Done"].map((v) => ({ value: v, label: v })),
                        true,
                      )}
                      {input("dueDate", "Due date", "date")}
                    </>
                  )}
                </div>
              </section>
              {(kind === "people" || kind === "organizations") && (
                <ContactMethodsEditor
                  value={data.contactMethods}
                  onChange={(contactMethods) => setData((current) => ({ ...current, contactMethods }))}
                />
              )}
              {kind !== "projects" && (
                <section className="record-section">
                  <h3>Relationships</h3>
                  <div className="form-grid">
                    {["people", "opportunities", "tasks", "notes"].includes(
                      kind,
                    ) && ref("organizationId", "Organization", "organizations")}
                    {["opportunities", "tasks", "notes"].includes(kind) &&
                      ref(
                        "personId",
                        kind === "notes" ? "Person" : "Contact",
                        "people",
                      )}
                    {["tasks", "notes"].includes(kind) &&
                      ref("opportunityId", "Opportunity", "opportunities")}
                    {ref("projectId", "Project", "projects")}
                  </div>
                </section>
              )}
              <section className="record-section">
                <h3>Ownership & preferences</h3>
                <div className="form-grid">
                  {select(
                    "ownerId",
                    "Owner",
                    members.map((m) => ({ value: m.id, label: m.name })),
                    kind === "opportunities" &&
                      !["Won", "Lost"].includes(data.stage),
                  )}
                  {["people", "organizations"].includes(kind) && (
                    <>
                      {select(
                        "communication",
                        "Communication preference",
                        ["Unknown", "Allowed", "Do not contact"].map((v) => ({
                          value: v,
                          label: v,
                        })),
                      )}
                      {input("wallet", "Wallet reference (unverified)")}
                    </>
                  )}
                </div>
              </section>
              <section className="record-section">
                <h3>Context</h3>
                <div className="form-grid">
                  {input("source", "Source / reference")}
                  <label className="full-span">
                    {kind === "notes" ? "Note" : "Description / context"}
                    <textarea
                      rows={5}
                      maxLength={4000}
                      value={data.description}
                      onChange={(e) => update("description", e.target.value)}
                    />
                  </label>
                </div>
              </section>
            </fieldset>
          )}
          <p className="small muted shared-content-help">
            The description and record fields are shared with everyone who can
            access this record. Assignment does not grant access.
          </p>
          {isOwner && !demo && (
            <>
              <details className="sharing-panel">
                <summary>Your private note</summary>
                <p className="small muted">
                  Only you can read this, including when there are other
                  workspace owners. Excluded from exports, shared activity, and
                  emails.
                </p>
                {privateLoading ? (
                  <p role="status">Loading your private note…</p>
                ) : privateError ? (
                  <div className="error" role="alert">
                    {privateError}{" "}
                    <button
                      data-insights="retry-private-note"
                      type="button"
                      className="button"
                      onClick={() => setPrivateRetry((v) => v + 1)}
                    >
                      Retry private note
                    </button>
                  </div>
                ) : !editingProfile ? (
                  <p className="profile-text">
                    {privateOriginal.content || "No private note."}
                  </p>
                ) : (
                  <label>
                    Private context
                    <textarea
                      rows={5}
                      maxLength={20000}
                      aria-label="Private context"
                      value={privateDraft}
                      disabled={!editable || busy}
                      onChange={(e) => setPrivateDraft(e.target.value)}
                    />
                  </label>
                )}
              </details>
              <RecordSharing
                records={records}
                members={members}
                record={record}
                data={data}
                value={visibility}
                onChange={setVisibility}
                disabled={!editable || busy}
              />
            </>
          )}
          {error && (
            <div className="error modal-error" role="alert">
              {error}
            </div>
          )}
          {record && onOpen && (
            <RelatedRecords
              record={record}
              records={records}
              busy={busy}
              onOpen={(related) => {
                if (!dirty || window.confirm("Discard your unsaved changes?"))
                  onOpen(related);
              }}
            />
          )}
          {record && (
            <RelationshipTimeline
              workspace={workspace}
              record={record}
              records={records}
              demo={demo}
            />
          )}
          {record && (
            <div className="record-meta">
              Version {record.version} · Updated{" "}
              {new Date(record.updated_at).toLocaleString()}
            </div>
          )}
        </div>
        <div className="modal-actions">
          {onDelete && canEdit && (editingProfile || !!record?.archived_at) && (
            <button
              data-insights="delete-record"
              type="button"
              className="text-button danger"
              onClick={onDelete}
              disabled={busy}
            >
              {record?.archived_at ? "Restore record" : "Archive record"}
            </button>
          )}
          <div className="toolbar-spacer" />
          <button
            data-insights="close"
            type="button"
            className="button"
            onClick={closeEditor}
            disabled={busy}
          >
            Close
          </button>
          {record && editingProfile && (
            <button
              type="button"
              className="button"
              disabled={busy}
              onClick={() => {
                if (dirty && !window.confirm("Discard your unsaved changes?"))
                  return;
                setData(record.data);
                setVisibility(record.visibility_ids ?? null);
                setPrivateDraft(privateOriginal.content);
                setCustomType(false);
                setEditingProfile(false);
              }}
            >
              Cancel editing
            </button>
          )}
          {editable && (
            <button className="button primary" disabled={busy}>
              {busy ? (
                <LoaderCircle size={16} className="spin" />
              ) : (
                <Check size={16} />
              )}
              Save record
            </button>
          )}
        </div>
      </form>
    </Modal>
  );
}
function Importer({
  kind,
  existing,
  busy,
  error,
  onClose,
  onImport,
}: {
  kind: "people" | "organizations";
  existing: CrmRecord[];
  busy: boolean;
  error: string;
  onClose: () => void;
  onImport: (rows: RecordData[]) => void;
}) {
  const fields = [
    "name",
    "email",
    "title",
    "website",
    "category",
    "source",
    "description",
  ];
  const [rawRows, setRawRows] = useState<Record<string, string>[]>([]),
    [headers, setHeaders] = useState<string[]>([]),
    [mapping, setMapping] = useState<Record<string, string>>({}),
    [skippedNames, setSkippedNames] = useState<string[]>([]);
  const [rows, setRows] = useState<RecordData[]>([]),
    [skipped, setSkipped] = useState(0),
    [problem, setProblem] = useState("");
  async function read(file?: File) {
    if (!file) return;
    setRows([]);
    setRawRows([]);
    setHeaders([]);
    setSkipped(0);
    setProblem("");
    if (file.size > 1_000_000) {
      setProblem("Choose a CSV smaller than 1 MB.");
      return;
    }
    const csv = Papa.parse<Record<string, string>>(await file.text(), {
      header: true,
      skipEmptyLines: "greedy",
    });
    if (csv.errors.length) {
      setProblem(
        "The CSV could not be read. Check the column headers and quoting.",
      );
      return;
    }
    if (csv.data.length > 500) {
      setProblem("Import up to 500 rows at a time.");
      return;
    }
    setRawRows(csv.data);
    setHeaders(csv.meta.fields || []);
    setMapping(
      Object.fromEntries(
        fields.map((field) => [
          field,
          (csv.meta.fields || []).find((h) => h.toLowerCase() === field) || "",
        ]),
      ),
    );
  }
  useEffect(() => {
    if (!rawRows.length) return;
    setRows([]);
    setProblem("");
    setSkippedNames([]);
    let skip = 0;
    const skippedLabels: string[] = [];
    const found = existing.filter((r) => r.kind === kind).map((r) => r.data),
      valid: RecordData[] = [];
    for (const [i, r] of rawRows.entries()) {
      const mapped = Object.fromEntries(
        Object.entries(mapping).map(([field, header]) => [
          field,
          r[header] || "",
        ]),
      );
      const item = recordSchema.safeParse({
        name: mapped.name,
        email: mapped.email || "",
        title: mapped.title || "",
        website: mapped.website || "",
        category: mapped.category || "",
        source: mapped.source || "CSV import",
        description: mapped.description || "",
      });
      if (!item.success) {
        setProblem(
          `Row ${i + 2}: ${item.error.issues.map((e) => e.message).join(", ")}`,
        );
        return;
      }
      if (
        [...found, ...valid].some((d) => sameImportIdentity(d, item.data, kind))
      ) {
        skip++;
        skippedLabels.push(item.data.name);
        continue;
      }
      valid.push(item.data);
    }
    setRows(valid);
    setSkipped(skip);
    setSkippedNames(skippedLabels);
  }, [rawRows, mapping, existing, kind]);
  return (
    <Modal title={`Import ${kind}`} onClose={onClose} wide>
      <div className="modal-body">
        <p>
          Choose a CSV, then map its columns. Name is required; other fields are
          optional.
        </p>
        <label className="file-label">
          Choose CSV
          <input
            type="file"
            accept=".csv,text/csv"
            onChange={(e) => void read(e.target.files?.[0])}
          />
        </label>
        <p className="small">
          Up to 500 rows. Matching email addresses or websites are skipped.
          Names match only when both records lack email and website. Records are
          never merged or overwritten. Relationships and ownership can be added
          after import.
        </p>
        {headers.length > 0 && (
          <fieldset disabled={busy}>
            <legend>Column mapping</legend>
            {fields.map((field) => (
              <label key={field}>
                {field}
                <select
                  aria-label={"Map " + field}
                  value={mapping[field] || ""}
                  onChange={(e) =>
                    setMapping({ ...mapping, [field]: e.target.value })
                  }
                >
                  <option value="">
                    {field === "name" ? "Choose name column" : "Not imported"}
                  </option>
                  {headers.map((h) => (
                    <option key={h} value={h}>
                      {h}
                    </option>
                  ))}
                </select>
              </label>
            ))}
          </fieldset>
        )}
        {skippedNames.length > 0 && (
          <details>
            <summary>Review {skippedNames.length} skipped matches</summary>
            <ul>
              {skippedNames.map((name, i) => (
                <li key={i}>{name}</li>
              ))}
            </ul>
          </details>
        )}
        {(problem || error) && (
          <div className="error" role="alert">
            {problem || error}
          </div>
        )}
        {rows.length > 0 && (
          <>
            <div className="import-summary">
              <strong>{rows.length} ready to import</strong>
              <span>{skipped} duplicates skipped</span>
            </div>
            <div className="table-wrap import-preview">
              <table>
                <thead>
                  <tr>
                    <th>Name</th>
                    <th>Email</th>
                    <th>Type / role</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r, i) => (
                    <tr key={i}>
                      <td>{r.name}</td>
                      <td>{r.email || "—"}</td>
                      <td>{r.title || r.category || "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
        {!rows.length && skipped > 0 && (
          <p>All {skipped} rows already exist.</p>
        )}
      </div>
      <div className="modal-actions">
        <button data-insights="cancel" className="button" onClick={onClose}>
          Cancel
        </button>
        <button
          disabled={busy || !rows.length || !!problem}
          className="button primary"
          onClick={() => onImport(rows)}
        >
          Import {rows.length} records
        </button>
      </div>
    </Modal>
  );
}
