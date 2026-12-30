import { PullReference } from "./pull-reference.tsx";
import { Avatar } from "./personal-menu.tsx";
import { MergedPullIcon, OpenPullIcon, ArrowLeftIcon } from "./icons.tsx";
import { Progress } from "./uiarc/progress/progress";
import ArcButton from "./uiarc/button/button";
import { ReadError, readFailure, useRead } from "./read-error.tsx";
import {
  useEffect,
  useCallback,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { workspaceApi } from "./workspace-api.ts";
import { Button, LinkButton } from "@cloudflare/kumo/components/button";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Popover } from "@cloudflare/kumo/components/popover";
import { DropdownMenu } from "@cloudflare/kumo/components/dropdown";
import { Input } from "@cloudflare/kumo/components/input";
import {
  CloseButton,
  ControlTooltip,
  TruncatedText,
  DialogFrame,
  useInertBackground,
  containTabFocus,
  NativeSelect,
} from "./ui.tsx";
import { ReviewMarkdown } from "./review-markdown.tsx";
import {
  ComparisonViewer,
  defaultComparisonPreferences,
} from "./review-comparison.tsx";
import { ReviewHeading } from "./check-list.tsx";
import { navigate, type RequestFn } from "./model.ts";
import { dashboardAddress } from "./address.ts";
import { reviewPath, type ReviewLocation } from "../src/review-route.ts";
import { oldestReviewFirst } from "../src/review-order.ts";
import type { Review, ReviewFeed } from "../src/reviews.ts";
import {
  DownIcon as ChevronDown,
  PreviousIcon as Previous,
  NextIcon as Next,
  ListIcon as QueueIcon,
  RefreshIcon as Refresh,
  ClosePullRequestIcon,
  CheckIcon as Check,
  MoveBackIcon as Later,
  InfoIcon as Info,
  CopyIcon as Copy,
  HistoryIcon as History,
  DownloadIcon as Download,
  SettingsIcon as Gear,
} from "./icons.tsx";

function QueuePreview({ kind, src }: { kind: "image" | "video"; src: string }) {
  const [failed, setFailed] = useState(false);
  if (failed) return null;
  return kind === "image" ? (
    <img src={src} alt="" loading="lazy" onError={() => setFailed(true)} />
  ) : (
    <video
      src={`${src}#t=0.1`}
      muted
      playsInline
      preload="metadata"
      onError={() => setFailed(true)}
    />
  );
}

type Connection = {
  configured: boolean;
  installations: { installation_id: number; account_login: string }[];
};
type Repository = { id: number; full_name: string };
export function Reviews({
  reviewer,
  canDecide,
  request,
  location,
}: {
  request: RequestFn;
  location: ReviewLocation;
  reviewer?: { name: string; photo?: string | null };
  canDecide: boolean;
}) {
  const [connection, setConnection] = useState<Connection>();
  const [chosenInstallation, setInstallation] = useState(0);
  const [repositories, setRepositories] = useState<Repository[]>();
  const [chosenRepository, setRepository] = useState("");
  const repository = location.repository || chosenRepository;
  const owner = location.repository?.split("/")[0];
  const installation = owner
    ? connection?.installations.find(
        (item) => item.account_login.toLowerCase() === owner.toLowerCase(),
      )?.installation_id || 0
    : chosenInstallation;
  const routeError =
    connection && owner && !installation
      ? `Connect GitHub access for ${owner}.`
      : "";
  const [sourceOpen, setSourceOpen] = useState(false);
  const [sourceMenu, setSourceMenu] = useState<HTMLDivElement | null>(null);
  useInertBackground(sourceMenu);
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(1),
    [more, setMore] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState<ReturnType<typeof readFailure>>();
  const readConnection = useCallback(
    async (signal: AbortSignal) => {
      const value = await request<Connection>("/api/reviews");
      if (signal.aborted) return;
      setConnection(value);
      setInstallation(value.installations[0]?.installation_id || 0);
    },
    [request],
  );
  const connectionError = useRead(readConnection);
  const readRepositories = useCallback(
    async (signal: AbortSignal) => {
      setRepositories(undefined);
      setRepository("");
      setPage(1);
      setMore(false);
      setError(undefined);
      setBusy(!!installation);
      if (!installation) return;
      try {
        const value = await request<{
          repositories: Repository[];
          hasMore: boolean;
        }>("/api/reviews/repositories", "POST", {
          installationId: installation,
          page: 1,
        });
        if (signal.aborted) return;
        setRepositories(value.repositories);
        setRepository(value.repositories[0]?.full_name || "");
        setMore(value.hasMore);
      } finally {
        if (!signal.aborted) setBusy(false);
      }
    },
    [installation, request],
  );
  const repositoryError = useRead(readRepositories);
  async function nextRepositories() {
    setBusy(true);
    try {
      const value = await request<{
        repositories: Repository[];
        hasMore: boolean;
      }>("/api/reviews/repositories", "POST", {
        installationId: installation,
        page: page + 1,
      });
      setError(undefined);
      setRepositories((old) => [...(old ?? []), ...value.repositories]);
      setPage(page + 1);
      setMore(value.hasMore);
    } catch (e) {
      setError(readFailure(e));
    } finally {
      setBusy(false);
    }
  }
  const shortName = repository.split("/").pop() || "Choose repository";
  const repositoryLabel =
    (repositories?.filter(
      (item) => item.full_name.split("/").pop() === shortName,
    ).length ?? 0) > 1
      ? repository
      : shortName;
  const filtered = (repositories ?? []).filter((item) =>
    item.full_name.toLowerCase().includes(query.trim().toLowerCase()),
  );
  const accounts = [
    ...new Set(filtered.map((item) => item.full_name.split("/")[0]!)),
  ];
  return (
    <section className="review-workspace" aria-label="Pull request reviews">
      <header className="review-source">
        <ReviewHeading current="fixes" />
        {!connection && !connectionError && (
          <p role="status">Loading GitHub connections…</p>
        )}
        {connection?.installations.length ? (
          <Popover
            modal
            open={sourceOpen}
            onOpenChange={(open) => {
              setSourceOpen(open);
              if (!open) setQuery("");
            }}
          >
            <Popover.Trigger
              render={
                <Button
                  variant="secondary"
                  className="review-source-trigger"
                  aria-label={`Choose repository: ${repository || (busy ? "Loading repositories…" : "Choose repository")}`}
                  title={repository || undefined}
                />
              }
            >
              <span className="review-source-label">
                {repository
                  ? repositoryLabel
                  : busy
                    ? "Loading repositories…"
                    : "Choose repository"}
              </span>
              <ChevronDown aria-hidden="true" />
            </Popover.Trigger>
            <Popover.Content align="end" className="review-source-menu">
              <div
                className="review-source-menu-content"
                ref={setSourceMenu}
                onKeyDown={containTabFocus}
              >
                <Popover.Title hidden>Choose repository</Popover.Title>
                <div className="review-source-search">
                  <Input
                    aria-label="Search repositories"
                    placeholder="Search repositories…"
                    type="search"
                    value={query}
                    onValueChange={setQuery}
                  />
                  <ControlTooltip label="Close repository menu">
                    <Popover.Close
                      render={
                        <CloseButton aria-label="Close repository menu" />
                      }
                    />
                  </ControlTooltip>
                </div>
                {connection.installations.length > 1 && (
                  <label>
                    GitHub account
                    <NativeSelect
                      aria-label="GitHub account"
                      value={installation}
                      disabled={busy}
                      onChange={(e) => {
                        setInstallation(Number(e.target.value));
                        navigate(reviewPath());
                        setQuery("");
                      }}
                    >
                      {connection.installations.map((item) => (
                        <option
                          key={item.installation_id}
                          value={item.installation_id}
                        >
                          {item.account_login}
                        </option>
                      ))}
                    </NativeSelect>
                  </label>
                )}
                <div className="review-source-results">
                  {accounts.map((account) => (
                    <section key={account} aria-label={account}>
                      <h3>{account}</h3>
                      {filtered
                        .filter((item) =>
                          item.full_name.startsWith(account + "/"),
                        )
                        .map((item) => (
                          <Button
                            key={item.id}
                            variant="ghost"
                            aria-label={item.full_name}
                            aria-pressed={item.full_name === repository}
                            onClick={() => {
                              navigate(reviewPath(item.full_name));
                              setSourceOpen(false);
                              setQuery("");
                            }}
                          >
                            <span>{item.full_name.split("/").pop()}</span>
                            {item.full_name === repository && (
                              <Check aria-hidden="true" />
                            )}
                          </Button>
                        ))}
                    </section>
                  ))}
                  {!filtered.length && (busy || repositories) && (
                    <p role="status">
                      {busy
                        ? "Loading repositories…"
                        : repositories?.length
                          ? "No repositories match your search."
                          : "No repositories selected."}
                    </p>
                  )}
                  {more && error?.status !== 403 && (
                    <Button
                      variant="secondary"
                      disabled={busy}
                      onClick={() => void nextRepositories()}
                    >
                      More repositories
                    </Button>
                  )}
                </div>
                <div className="review-source-actions">
                  <ControlTooltip label="Manage GitHub access">
                    <LinkButton
                      variant="ghost"
                      shape="square"
                      href={workspaceApi(
                        "/api/integrations/github/start?returnTo=reviews",
                      )}
                      aria-label="Manage GitHub access"
                    >
                      <Gear aria-hidden="true" />
                    </LinkButton>
                  </ControlTooltip>
                </div>
              </div>
            </Popover.Content>
          </Popover>
        ) : connection ? (
          <div className="review-empty">
            <h2>Connect a repository</h2>
            <p>Choose the repositories Lux can access on GitHub.</p>
            {connection.configured ? (
              <a
                href={workspaceApi(
                  "/api/integrations/github/start?returnTo=reviews",
                )}
              >
                Connect GitHub
              </a>
            ) : (
              <p>
                GitHub repository access is not configured for this Lux server.
              </p>
            )}
          </div>
        ) : null}
      </header>
      {connectionError && <ReadError {...connectionError} />}
      {repositoryError && <ReadError {...repositoryError} />}
      {error ? (
        <ReadError
          {...error}
          pending={busy}
          retry={() => void nextRepositories()}
        />
      ) : routeError ? (
        <p role="alert" className="form-error">
          {routeError}
        </p>
      ) : null}
      {repository && installation > 0 && (
        <ReviewSession
          canDecide={canDecide}
          reviewer={reviewer}
          key={`${installation}:${repository}`}
          installationId={installation}
          repository={repository}
          number={location.number}
          request={request}
        />
      )}
    </section>
  );
}
function ReviewSession({
  reviewer,
  canDecide,
  installationId,
  repository,
  number,
  request,
}: {
  installationId: number;
  reviewer?: { name: string; photo?: string | null };
  repository: string;
  number?: string;
  canDecide: boolean;
  request: RequestFn;
}) {
  const [feed, setFeed] = useState<ReviewFeed>(),
    [bugs, setBugs] = useState<Review[]>([]);
  const [loading, setLoading] = useState(true),
    [error, setError] = useState(""),
    [queueOpen, setQueueOpen] = useState(
      () => matchMedia("(min-width: 761px)").matches,
    ),
    [dialog, setDialog] = useState("");
  const [detailsOpen, setDetailsOpen] = useState(false);
  // Phones open on the comparison; the description is one tap away.
  const [descriptionOpen, setDescriptionOpen] = useState(
    () => matchMedia("(min-width: 761px)").matches,
  );
  const [comparisonPreferences, setComparisonPreferences] = useState(
    defaultComparisonPreferences,
  );
  const [feedback, setFeedback] = useState(""),
    [busy, setBusy] = useState(false),
    [submitError, setSubmitError] = useState(""),
    [notice, setNotice] = useState("");
  const [history, setHistory] = useState<string[]>([]),
    [page, setPage] = useState(1),
    [mobile, setMobile] = useState(false);
  const [queueRoot, setQueueRoot] = useState<HTMLDivElement | null>(null);
  const [comparisonControls, setComparisonControls] =
    useState<HTMLDivElement | null>(null);
  const moreTrigger = useRef<HTMLButtonElement>(null);
  const navigationFocus = useRef<string | null>(null);
  const [moreMenu, setMoreMenu] = useState<HTMLDivElement | null>(null);
  useInertBackground(
    moreMenu?.querySelector<HTMLElement>('[role="menu"]') ?? null,
  );
  const root = useRef<HTMLDivElement>(null),
    trigger = useRef<HTMLButtonElement>(null),
    lock = useRef(false),
    order = useRef<string[]>([]),
    revision = useRef(0),
    receipt = useRef("");
  const [nativeFullscreen, setNativeFullscreen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const fullscreen = nativeFullscreen || expanded;
  const restoreFocus = useRef<HTMLElement | null>(null);
  useInertBackground(expanded ? root.current : null);
  useEffect(() => {
    const update = () =>
      setNativeFullscreen(document.fullscreenElement === root.current);
    document.addEventListener("fullscreenchange", update);
    return () => document.removeEventListener("fullscreenchange", update);
  }, []);
  useEffect(() => {
    if (!expanded) return;
    root.current?.focus();
    return () => restoreFocus.current?.focus();
  }, [expanded]);
  async function toggleFullscreen() {
    if (expanded) {
      setExpanded(false);
      return;
    }
    restoreFocus.current = document.activeElement as HTMLElement;
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await root.current?.requestFullscreen();
    } catch {
      setExpanded(true);
    }
  }
  const selectedId = number;
  const bug = bugs.find((item) => item.id === selectedId),
    index = bugs.findIndex((item) => item.id === selectedId);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target;
      if (
        !["ArrowLeft", "ArrowRight"].includes(event.key) ||
        event.defaultPrevented ||
        event.repeat ||
        event.isComposing ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        (document.fullscreenElement &&
          document.fullscreenElement !== root.current) ||
        !(target instanceof HTMLElement) ||
        (target !== document.body && !root.current?.contains(target)) ||
        target.isContentEditable ||
        target.closest(
          'input, textarea, select, video[controls], audio, [aria-haspopup]:not([aria-haspopup="false"]), [role="slider"], [role="tablist"], [role="combobox"]',
        )
      )
        return;
      if (
        [
          ...document.querySelectorAll(
            '[role="menu"], [role="dialog"], [role="listbox"]',
          ),
        ].some(
          (layer) => layer !== root.current && layer.getClientRects().length,
        )
      )
        return;
      const button = root.current?.querySelector<HTMLButtonElement>(
        `button[aria-keyshortcuts="${event.key}"]`,
      );
      if (
        !button ||
        button.disabled ||
        button.closest("[inert]") ||
        !button.getClientRects().length
      )
        return;
      event.preventDefault();
      if (target.closest(".review-queue-entry")) button.focus();
      button.click();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);
  useEffect(() => {
    const label = navigationFocus.current;
    if (!label) return;
    navigationFocus.current = null;
    const button = root.current?.querySelector<HTMLButtonElement>(
      `button[aria-label="${label}"]`,
    );
    const target =
      button && !button.disabled
        ? button
        : root.current?.querySelector<HTMLElement>(".review-title h2");
    target?.focus();
  }, [selectedId]);
  useEffect(() => {
    const query = matchMedia("(max-width: 760px)");
    const update = () => setMobile(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  useEffect(() => {
    root.current?.querySelectorAll("video").forEach((v) => v.pause());
    if (
      number &&
      bugs.some((item) => item.id === number && !item.publication)
    ) {
      setLoading(false);
      setError("");
    } else void load(1, number);
    return () => {
      revision.current++;
      root.current?.querySelectorAll("video").forEach((v) => v.pause());
    };
  }, [request, number]);
  useEffect(() => {
    const list = queueRoot;
    const scroll = mobile ? list?.closest(".dialog-body") : list;
    if (!list || !scroll) return;
    // Keep each button's full accessible name when its offscreen contents are not painted.
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries)
          entry.target.classList.toggle(
            "queue-offscreen",
            entry.intersectionRect.height <
              entry.boundingClientRect.height - 1 ||
              entry.intersectionRect.width < entry.boundingClientRect.width - 1,
          );
      },
      { root: scroll, threshold: [0, 1] },
    );
    list
      .querySelectorAll(".review-queue-entry")
      .forEach((item) => observer.observe(item));
    return () => observer.disconnect();
  }, [queueOpen, mobile, bugs, queueRoot]);
  useEffect(() => {
    if (mobile || !queueRoot) return;
    const selected = queueRoot.querySelector('[aria-current="true"]');
    if (selected)
      queueRoot.scrollLeft +=
        selected.getBoundingClientRect().left -
        queueRoot.getBoundingClientRect().left;
  }, [selectedId, queueRoot, mobile, bugs]);
  async function load(nextPage = 1, requestedNumber = number, quiet = false) {
    const version = ++revision.current;
    // The color scheme lives in the query string. Changing it leaves the
    // selected review alone, even while a decision refreshes the queue.
    const currentReview = () => dashboardAddress() || window.location.pathname;
    const opened = currentReview();
    if (!quiet) setLoading(true);
    setError("");
    try {
      const value = await request<ReviewFeed>("/api/reviews/search", "POST", {
        installationId,
        repository,
        page: nextPage,
        ...(requestedNumber ? { number: Number(requestedNumber) } : {}),
      });
      if (version !== revision.current) return;
      setFeed(value);
      setPage(nextPage);
      const next =
        nextPage === 1
          ? value.bugs
          : [
              ...bugs,
              ...value.bugs.filter((b) => !bugs.some((o) => o.id === b.id)),
            ];
      next.sort(
        (a, b) =>
          (order.current.indexOf(a.id) < 0
            ? 1e6
            : order.current.indexOf(a.id)) -
            (order.current.indexOf(b.id) < 0
              ? 1e6
              : order.current.indexOf(b.id)) || oldestReviewFirst(a, b),
      );
      setBugs(next);
      if (currentReview() === opened && requestedNumber === "")
        navigate(reviewPath(repository, next[0]?.id), true);
      else if (
        currentReview() === opened &&
        !number &&
        !location.pathname.endsWith("/" + repository)
      )
        navigate(reviewPath(repository), true);
    } catch (e) {
      if (version !== revision.current) return;
      const { status, message } = readFailure(e);
      const transient =
        status === undefined ||
        status === 408 ||
        status === 429 ||
        status >= 500;
      if (quiet && transient && !lock.current) return;
      if (!transient) {
        setFeed(undefined);
        setBugs([]);
        setDialog("");
        setDetailsOpen(false);
        setHistory([]);
        setNotice("");
      }
      setError(message);
    } finally {
      if (version === revision.current) setLoading(false);
    }
  }
  useEffect(() => {
    const refresh = () => {
      if (
        document.visibilityState === "visible" &&
        !dialog &&
        !lock.current &&
        !loading &&
        !error &&
        page === 1
      )
        void load(1, number, true);
    };
    window.addEventListener("focus", refresh);
    const timer = window.setInterval(refresh, 60000);
    return () => {
      window.removeEventListener("focus", refresh);
      window.clearInterval(timer);
    };
  }, [number, dialog, loading, error, page, request, repository]);
  function select(id: string) {
    navigationFocus.current =
      root.current
        ?.querySelector(".review-navigation button:focus")
        ?.getAttribute("aria-label") || null;
    root.current?.querySelectorAll("video").forEach((v) => v.pause());
    navigate(reviewPath(repository, id));
    if (mobile) setQueueOpen(false);
  }
  function open(next: string) {
    root.current?.querySelectorAll("video").forEach((v) => v.pause());
    setFeedback("");
    setSubmitError("");
    receipt.current = crypto.randomUUID();
    setDialog(next);
  }
  function moveBack() {
    if (!bug) return;
    if (bugs.length === 1) {
      setNotice("This is the only PR in the queue.");
      return;
    }
    const next = bugs.filter((b) => b.id !== bug.id).concat(bug);
    order.current = next.map((b) => b.id);
    setBugs(next);
    select(next[0]!.id);
    setNotice("Moved to the back of the queue.");
  }
  async function submit() {
    if (lock.current || !bug) return;
    if (dialog === "changes" && !feedback.trim()) {
      setSubmitError("Enter the change you need.");
      return;
    }
    const submitted = revision.current;
    lock.current = true;
    setBusy(true);
    setSubmitError("");
    try {
      const result = await request<{
        message: string;
        verification?: "started" | "unavailable";
      }>("/api/reviews/decision", "POST", {
        installationId,
        repository,
        number: Number(bug.id),
        sha: bug.sha,
        action: dialog,
        requestId: receipt.current,
        ...(dialog === "changes" ? { feedback: feedback.trim() } : {}),
      });
      setHistory((old) => [...old, result.message]);
      setNotice(
        result.verification === "unavailable"
          ? result.message +
              " Verification unavailable. Open the finding to start a check."
          : result.verification === "started"
            ? result.message + " Verifying fix."
            : result.message,
      );
      setDialog("");
      if (revision.current === submitted && root.current) {
        if ((dialog === "merge" || dialog === "deny") && !bug.publication) {
          await load(1, "");
        } else if (dialog === "merge" || dialog === "deny") {
          setFeed(
            (old) =>
              old && {
                ...old,
                closed: {
                  id: bug.id,
                  merged: dialog === "merge",
                  findingId: bug.publication?.findingId || "",
                },
              },
          );
          setBugs((old) => old.filter((item) => item.id !== bug.id));
        } else await load(1, bug.id, true);
      }
    } catch (e) {
      if (dialog === "ready" || dialog === "merge") {
        setDialog("");
        setNotice((e as Error).message);
        await load(1, bug.id, true);
      } else setSubmitError((e as Error).message);
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  async function copyLink() {
    if (!bug) return;
    try {
      await navigator.clipboard.writeText(bug.url);
      setNotice("Pull request link copied.");
    } catch {
      setNotice("Could not copy the link. Open the pull request instead.");
    }
  }
  async function download(phase: "before" | "after") {
    if (!bug?.evidence) return;
    try {
      const response = await fetch(bug.evidence[phase]);
      if (!response.ok) throw new Error();
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement("a");
      link.href = url;
      link.download = `pr-${bug.id}-${phase}.${bug.evidence.kind === "image" ? "png" : "mp4"}`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    } catch {
      setNotice(
        "Could not download the evidence. Open the pull request instead.",
      );
    }
  }
  function icon(
    label: string,
    graphic: ReactNode,
    onClick: () => void,
    disabled = false,
    className = "",
    shortcut?: "ArrowLeft" | "ArrowRight",
  ) {
    return (
      <ControlTooltip
        key={label}
        label={
          shortcut
            ? `${label} (${shortcut === "ArrowLeft" ? "Left arrow" : "Right arrow"})`
            : label
        }
      >
        <Button
          variant="ghost"
          shape="square"
          aria-label={label}
          data-ui-tooltip={`review-${shortcut}-tooltip`}
          aria-keyshortcuts={shortcut}
          disabled={disabled}
          onClick={onClick}
          className={className}
        >
          {graphic}
        </Button>
      </ControlTooltip>
    );
  }
  const showDialog =
    dialog && (canDecide || dialog === "history" || dialog === "details");
  const unavailable = !bug || busy || loading || !!error;
  const blocked =
    !!bug?.publication &&
    (!bug.checked || !bug.publication.current || !!bug.mergeBlocker);
  const leading = null;
  const trailing = (
    <>
      <div
        className="review-navigation"
        role="group"
        aria-label="Review navigation"
      >
        {icon(
          "Previous review",
          <Previous />,
          () => select(bugs[index - 1]!.id),
          unavailable || index <= 0,
          "",
          "ArrowLeft",
        )}
        {icon(
          "Next review",
          <Next />,
          () => select(bugs[index + 1]!.id),
          unavailable || index >= bugs.length - 1,
          "",
          "ArrowRight",
        )}
      </div>
      {canDecide && (
        <div className="primary-actions">
          <ControlTooltip label="Request changes">
            <ArcButton
              size="sm"
              variant="secondary"
              disabled={unavailable}
              onClick={() => open("changes")}
            >
              Request changes
            </ArcButton>
          </ControlTooltip>
          {bug?.draft && bug.publication ? (
            <ArcButton
              size="sm"
              className="primary-action"
              disabled={unavailable || blocked}
              onClick={() => open("ready")}
            >
              <OpenPullIcon />
              Mark ready
            </ArcButton>
          ) : (
            <ControlTooltip
              label={`Merge to ${feed?.targetBranch || "branch"}`}
            >
              <ArcButton
                size="sm"
                className="primary-action"
                disabled={unavailable || !bug?.evidence || bug.draft || blocked}
                onClick={() => open("merge")}
              >
                <MergedPullIcon />
                Merge to {feed?.targetBranch || "branch"}
              </ArcButton>
            </ControlTooltip>
          )}
        </div>
      )}
    </>
  );
  const queue = (
    <div className="review-queue-list" ref={setQueueRoot}>
      {bugs.map((item, i) => {
        const preview =
          item.evidence?.examples?.[0] ||
          (item.evidence
            ? { kind: item.evidence.kind, src: item.evidence.before }
            : null);
        return (
          <ControlTooltip key={item.id} label={item.title}>
            <Button
              key={item.id}
              variant="ghost"
              className="review-queue-entry"
              aria-label={`${i + 1} ${item.title} PR #${item.id} · ${item.author || ""}${item.draft ? " · Draft" : ""}`}
              aria-current={item.id === selectedId ? "true" : undefined}
              onClick={() => select(item.id)}
            >
              <span className="queue-number">{i + 1} </span>
              <span className="queue-thumbnail" aria-hidden="true">
                {preview ? (
                  <QueuePreview key={preview.src} {...preview} />
                ) : null}
              </span>
              <span className="queue-copy">
                <span>{item.title} </span>
                <small>
                  PR #{item.id} · {item.publication ? "Lux" : item.author}
                  {item.draft ? " · Draft" : ""}
                </small>
              </span>
            </Button>
          </ControlTooltip>
        );
      })}
      {feed?.hasMore && (
        <Button
          variant="secondary"
          disabled={loading}
          onClick={() => void load(page + 1)}
        >
          Load more PRs
        </Button>
      )}
    </div>
  );
  const closed = feed?.closed;
  const stale = feed?.stale;
  const inactive = closed || stale;
  if (!number || inactive?.id === number)
    return (
      <section
        className="review-landing"
        data-review-ready={!loading || undefined}
      >
        {inactive && number ? (
          <>
            <a href={reviewPath(repository)}>
              <ArrowLeftIcon /> Review queue
            </a>
            <PullReference
              id={inactive.id}
              state={
                closed
                  ? closed.merged
                    ? "Merged"
                    : "Closed"
                  : stale?.draft
                    ? "Draft"
                    : "Open"
              }
              url={`https://github.com/${repository}/pull/${inactive.id}`}
            />
            <p role="status">{stale?.message || notice}</p>
            {inactive.findingId && (
              <a href={`#finding/${inactive.findingId}`}>View finding</a>
            )}
          </>
        ) : (
          <>
            <h2>Review queue</h2>
            {error ? (
              <>
                <p role="alert">{error}</p>
                <Button onClick={() => void load()}>Try again</Button>
              </>
            ) : null}
            {bugs.length ? (
              <>
                <div className="review-row review-columns">
                  <span>Pull request</span>
                  <span>Author</span>
                  <span>Evidence</span>
                  <span>Opened</span>
                </div>
                {bugs.map((item) => (
                  <div key={item.id} className="review-row">
                    <div>
                      <a
                        className="review-link"
                        href={reviewPath(repository, item.id)}
                      >
                        {item.title}
                      </a>
                      <PullReference
                        id={item.id}
                        state={item.draft ? "Draft" : "Open"}
                        url={item.url}
                      />
                    </div>
                    <span>{item.publication ? "Lux" : item.author}</span>
                    <span>
                      {item.evidence?.kind === "video"
                        ? "Video"
                        : item.evidence
                          ? "Before / after"
                          : "Missing"}
                    </span>
                    <span>
                      {item.createdAt
                        ? new Date(item.createdAt).toLocaleDateString()
                        : null}
                    </span>
                  </div>
                ))}
              </>
            ) : !loading && !error ? (
              <p>Nothing waiting for review</p>
            ) : null}
            {loading && <p role="status">Loading the review queue…</p>}
            {feed?.hasMore && (
              <Button disabled={loading} onClick={() => void load(page + 1)}>
                Load more PRs
              </Button>
            )}
          </>
        )}
      </section>
    );
  return (
    <div
      className="review-session"
      ref={root}
      data-expanded={expanded}
      role={expanded ? "dialog" : undefined}
      aria-modal={expanded || undefined}
      aria-label={expanded ? "Review" : undefined}
      tabIndex={fullscreen ? -1 : undefined}
      onKeyDown={(event) => {
        if (!expanded) return;
        containTabFocus(event);
        if (
          event.key === "Escape" &&
          !event.defaultPrevented &&
          !(mobile && queueOpen) &&
          !dialog &&
          !moreMenu
        ) {
          event.preventDefault();
          setExpanded(false);
        }
      }}
      data-review-ready={!loading || undefined}
    >
      {bug?.publication && (
        <div className="review-meta">
          <a href={reviewPath(repository)}>
            <ArrowLeftIcon /> Review queue
          </a>
          <span>Lux</span>
          <a href={`#finding/${bug.publication.findingId}`}>View finding</a>
          <PullReference
            id={bug.id}
            state={bug.draft ? "Draft" : "Open"}
            url={bug.url}
          />
          <span role="status">
            {bug.mergeBlocker ||
              (bug.draft ? "" : bug.checked ? "Checks passed" : "Checking…")}
          </span>
        </div>
      )}
      <header className="review-header">
        <ControlTooltip label="Review queue">
          <Button
            ref={trigger}
            variant="ghost"
            shape="square"
            data-ui-tooltip="review-queue-tooltip"
            aria-label="Toggle review queue"
            aria-expanded={queueOpen}
            onClick={() => setQueueOpen((v) => !v)}
          >
            <QueueIcon />
          </Button>
        </ControlTooltip>
        <div className="review-heading">
          <TruncatedText
            className="review-title"
            text={bug?.title || "Review queue"}
          >
            <h2 tabIndex={0} />
          </TruncatedText>
          {bug && !bug.publication && (
            <TruncatedText
              className="review-reference"
              text={`${repository} · PR #${bug.id}${bug.draft ? " · Draft" : ""}`}
            >
              <a href={bug.url} target="_blank" rel="noreferrer" />
            </TruncatedText>
          )}
        </div>
        <nav className="review-header-controls" aria-label="Review navigation">
          <div
            className="review-comparison-controls"
            ref={setComparisonControls}
          />
          <DropdownMenu>
            <ControlTooltip label="More review actions">
              <DropdownMenu.Trigger
                data-ui-tooltip="review-actions-tooltip"
                render={
                  <Button
                    ref={moreTrigger}
                    variant="ghost"
                    aria-label="More review actions"
                  />
                }
              >
                More
              </DropdownMenu.Trigger>
            </ControlTooltip>
            <DropdownMenu.Content
              ref={setMoreMenu}
              container={fullscreen ? root.current : undefined}
              align="end"
              className="review-more-menu"
            >
              <DropdownMenu.Item
                icon={<Later />}
                disabled={unavailable}
                onClick={moveBack}
              >
                Move to back
              </DropdownMenu.Item>
              {canDecide && (
                <DropdownMenu.Item
                  icon={<ClosePullRequestIcon />}
                  disabled={unavailable}
                  onClick={() => open("deny")}
                >
                  Close PR
                </DropdownMenu.Item>
              )}
              <DropdownMenu.Separator />
              <DropdownMenu.Item
                icon={<Info />}
                disabled={!bug}
                onClick={() => setDetailsOpen((value) => !value)}
              >
                Pull request details
              </DropdownMenu.Item>
              <DropdownMenu.Item
                icon={<History />}
                onClick={() => open("history")}
              >
                Review history
              </DropdownMenu.Item>
              <DropdownMenu.Item
                icon={<Copy />}
                disabled={!bug}
                onClick={() => void copyLink()}
              >
                Copy pull request link
              </DropdownMenu.Item>
              <DropdownMenu.Item
                icon={<Refresh />}
                disabled={loading}
                onClick={() => void load()}
              >
                Refresh queue
              </DropdownMenu.Item>
              {bug?.evidence && !bug.evidence.examples && (
                <>
                  <DropdownMenu.Separator />
                  <DropdownMenu.Item
                    icon={<Download />}
                    onClick={() => void download("before")}
                  >
                    Download before evidence
                  </DropdownMenu.Item>
                  <DropdownMenu.Item
                    icon={<Download />}
                    onClick={() => void download("after")}
                  >
                    Download after evidence
                  </DropdownMenu.Item>
                </>
              )}
            </DropdownMenu.Content>
          </DropdownMenu>
        </nav>
      </header>
      <div className="review-body">
        <div className="review-main" role="region" aria-label="Current review">
          {detailsOpen && (
            <section
              className="review-details-panel"
              aria-label="Pull request details"
            >
              <div className="sheet-heading">
                <h3>Pull request details</h3>
                <ControlTooltip label="Close Pull request details">
                  <CloseButton
                    aria-label="Close Pull request details"
                    onClick={() => {
                      setDetailsOpen(false);
                      moreTrigger.current?.focus();
                    }}
                  />
                </ControlTooltip>
              </div>
              <div className="review-details">
                <ReviewMarkdown>
                  {bug?.evidence?.summary ||
                    "Comparison evidence is missing for this commit."}
                </ReviewMarkdown>
                <ol>
                  {bug?.evidence?.steps.map((s, i) => (
                    <li key={i}>
                      <ReviewMarkdown>{s}</ReviewMarkdown>
                    </li>
                  ))}
                </ol>
                <p>
                  Commit: <code>{bug?.sha}</code>
                </p>
                <p>
                  Target: <code>{feed?.targetBranch}</code>
                </p>
                <a href={bug?.url} target="_blank" rel="noreferrer">
                  Open pull request
                </a>
              </div>
            </section>
          )}
          {loading ? (
            <p>Loading the review queue…</p>
          ) : error ? (
            <div className="review-empty">
              <h3>Could not load GitHub</h3>
              <p role="alert">{error}</p>
              <Button variant="secondary" onClick={() => void load()}>
                Try again
              </Button>
            </div>
          ) : !bug ? (
            <div className="review-empty">
              <h3>Nothing waiting for review</h3>
            </div>
          ) : !bug.evidence ? (
            <div className="review-empty">
              <h3>Comparison evidence is missing</h3>
              <p>Add before and after evidence for the current commit.</p>
              <a href={bug.url} target="_blank" rel="noreferrer">
                Open pull request
              </a>
            </div>
          ) : (
            <ComparisonViewer
              key={`${bug.id}:${bug.sha}`}
              review={bug}
              preferences={comparisonPreferences}
              onPreferencesChange={setComparisonPreferences}
              descriptionOpen={descriptionOpen}
              onDescriptionOpenChange={setDescriptionOpen}
              onNotice={setNotice}
              leadingActions={leading}
              trailingActions={trailing}
              controlsContainer={comparisonControls}
              fullscreen={fullscreen}
              onToggleFullscreen={toggleFullscreen}
            />
          )}
          {(!bug?.evidence || loading || !!error) && (
            <footer className="review-actions" aria-label="Review actions">
              {leading}
              {trailing}
            </footer>
          )}
        </div>
        {!mobile && queueOpen && (
          <aside className="review-queue" aria-label="Review queue">
            <div className="review-queue-heading">
              <div>
                <h3>Review queue</h3>
                <p>
                  {Math.max(0, index + 1)} of {bugs.length}
                </p>
              </div>
              <ControlTooltip label="Close queue" portal>
                <CloseButton
                  aria-label="Close queue"
                  onClick={() => {
                    setQueueOpen(false);
                    trigger.current?.focus();
                  }}
                />
              </ControlTooltip>
            </div>
            {bugs.length > 0 && (
              <Progress
                aria-label="Position in review queue"
                value={Math.max(0, index + 1)}
                max={bugs.length}
              />
            )}
            {queue}
          </aside>
        )}
      </div>
      <p role="status" className="review-notice">
        {notice}
      </p>
      {mobile && queueOpen && (
        <Dialog.Root
          open
          onOpenChange={(value) => {
            if (!value) setQueueOpen(false);
          }}
        >
          <DialogFrame
            id="review-queue-dialog"
            container={fullscreen ? root.current : undefined}
            title="Review queue"
            onClose={() => {
              setQueueOpen(false);
              trigger.current?.focus();
            }}
          >
            {bugs.length > 0 && (
              <Progress
                aria-label="Position in review queue"
                value={Math.max(0, index + 1)}
                max={bugs.length}
              />
            )}
            {queue}
          </DialogFrame>
        </Dialog.Root>
      )}
      {showDialog && (
        <Dialog.Root
          open
          disablePointerDismissal={busy}
          onOpenChange={(value) => {
            if (!value && !busy) setDialog("");
          }}
        >
          <DialogFrame
            id="review-action-dialog"
            container={fullscreen ? root.current : undefined}
            title={
              dialog === "ready"
                ? "Mark ready for review?"
                : dialog === "merge"
                  ? `Merge to ${feed?.targetBranch}?`
                  : dialog === "deny"
                    ? "Close this PR?"
                    : dialog === "changes"
                      ? "Request changes"
                      : dialog === "details"
                        ? "Pull request details"
                        : "Review history"
            }
            onClose={() => {
              if (!busy) setDialog("");
            }}
          >
            {dialog === "history" ? (
              <div className="review-details">
                {history.length ? (
                  history.map((entry, i) => <p key={i}>{entry}</p>)
                ) : (
                  <p>No review decisions in this session.</p>
                )}
              </div>
            ) : (
              <form
                className="review-details"
                onSubmit={(e) => {
                  e.preventDefault();
                  void submit();
                }}
              >
                <p>
                  {dialog === "ready"
                    ? `Mark PR #${bug?.id}, commit ${bug?.sha.slice(0, 10)}, ready on GitHub.`
                    : dialog === "merge"
                      ? `Merge PR #${bug?.id}, commit ${bug?.sha.slice(0, 10)}, into ${feed?.targetBranch}.`
                      : dialog === "deny"
                        ? `Close PR #${bug?.id}. Its branch and evidence will remain.`
                        : `PR #${bug?.id}`}
                </p>
                {dialog === "changes" && (
                  <>
                    <div className="personal-summary">
                      <Avatar
                        label={reviewer?.name || "You"}
                        photo={reviewer?.photo}
                      />
                      {reviewer?.name || "You"}
                    </div>
                    <Input
                      label="What should change?"
                      render={<textarea rows={4} />}
                      required
                      maxLength={2000}
                      value={feedback}
                      disabled={busy}
                      onChange={(e) => setFeedback(e.target.value)}
                    />
                  </>
                )}
                {submitError && (
                  <p role="alert" className="form-error">
                    {submitError}
                  </p>
                )}
                <div className="actions">
                  <Button
                    type="button"
                    variant="secondary"
                    disabled={busy}
                    onClick={() => setDialog("")}
                  >
                    Cancel
                  </Button>
                  <Button
                    type="submit"
                    disabled={busy}
                    aria-busy={busy}
                    aria-live="polite"
                  >
                    {busy
                      ? dialog === "ready"
                        ? "Marking ready…"
                        : dialog === "merge"
                          ? "Merging…"
                          : "Sending…"
                      : dialog === "ready"
                        ? "Mark ready"
                        : dialog === "merge"
                          ? `Merge to ${feed?.targetBranch}`
                          : dialog === "deny"
                            ? "Close pull request"
                            : "Send request"}
                  </Button>
                </div>
              </form>
            )}
          </DialogFrame>
        </Dialog.Root>
      )}
    </div>
  );
}
