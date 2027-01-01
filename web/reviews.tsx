import { ConnectGithub, failedState } from "./github-connect.tsx";
import { leaveFor } from "./leave.ts";
import { useUnsavedChanges } from "./use-unsaved-changes.ts";
import { FixReview, UnsentComments, useReviewDrafts } from "./fix-review.tsx";
import { ExpiredReview } from "./expired-review.tsx";
import { PullStatus, reviewStatus } from "./pull-status.tsx";
import { ConfirmPopover } from "./confirmation.tsx";
import { allFixes, FixQueue, FixToolbar, matchesFix } from "./fix-queue.tsx";
import {
  Button as DecisionButton,
  LinkButton as ExternalLink,
} from "./arc/button.tsx";
import { Readout } from "./uiarc/animated-counter/animated-counter";
import { PullReference } from "./pull-reference.tsx";
import { Avatar } from "./personal-menu.tsx";
import { Progress } from "./uiarc/progress/progress";
import ArcButton from "./uiarc/button/button";
import { ReadError, readFailure, transientRead } from "./read-error.tsx";
import {
  useEffect,
  useLayoutEffect,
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
  ControlTooltip,
  TruncatedText,
  useInertBackground,
  containTabFocus,
  NativeSelect,
} from "./ui.tsx";
import { CloseButton, DialogFrame } from "./dialog/dialog.tsx";
import { ReviewMarkdown } from "./review-markdown.tsx";
import {
  ComparisonViewer,
  defaultComparisonPreferences,
} from "./review-comparison.tsx";
import { ReviewHeading } from "./check-list.tsx";
import { keptReads } from "./kept-reads.ts";
import { Pending, Placeholder, PlaceholderRows, Waiting } from "./loading.tsx";
import {
  arrangeFixes,
  fixesKey,
  readFixes,
  readRepositories,
  useFixSource,
  type KeptFixes,
  type RepositoryPage,
} from "./review-source.ts";
import { navigate, type RequestFn } from "./model.ts";
import { dashboardAddress } from "./address.ts";
import { reviewPath, type ReviewLocation } from "../src/review-route.ts";
import type { Review, ReviewFeed } from "../src/reviews.ts";
import {
  OpenIcon,
  ServiceLogo,
  MergedPullIcon,
  ArrowLeftIcon,
  ArrowRightIcon,
  MoreIcon,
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

export function Reviews({
  reviewer,
  restartNotice,
  canConnect,
  canDecide,
  request,
  location,
}: {
  restartNotice?: ReactNode;
  request: RequestFn;
  location: ReviewLocation;
  reviewer?: { name: string; photo?: string | null };
  canConnect: boolean;
  canDecide: boolean;
}) {
  const source = useFixSource(request, location.repository);
  const { connection, installation, repository, choose } = source;
  const owner = location.repository?.split("/")[0];
  const [sourceOpen, setSourceOpen] = useState(false);
  const [sourceMenu, setSourceMenu] = useState<HTMLDivElement | null>(null);
  useInertBackground(sourceMenu);
  const [query, setQuery] = useState("");
  const [later, setLater] = useState<
    RepositoryPage & { installation: number; page: number }
  >();
  const [turning, setTurning] = useState(false),
    [error, setError] = useState<ReturnType<typeof readFailure>>();
  // The pages after the first belong to one GitHub account.
  const added = later?.installation === installation ? later : undefined;
  const repositories = source.first && [
    ...source.first.repositories,
    ...(added?.repositories ?? []),
  ];
  const more = (added ?? source.first)?.hasMore ?? false;
  const waiting = installation > 0 && !source.first && !source.repositoryError;
  const busy = turning || waiting;
  // The Tests page counts the fixes of the repository opened last.
  useEffect(() => {
    if (installation && repository) choose(installation, repository);
  }, [choose, installation, repository]);
  useEffect(() => setError(undefined), [installation]);
  async function nextRepositories() {
    setTurning(true);
    const page = (added?.page ?? 1) + 1;
    try {
      const value = await readRepositories(request, installation, page);
      setError(undefined);
      setLater({
        installation,
        page,
        repositories: [...(added?.repositories ?? []), ...value.repositories],
        hasMore: value.hasMore,
      });
    } catch (e) {
      setError(readFailure(e));
    } finally {
      setTurning(false);
    }
  }
  const [filters, setFilters] = useState(allFixes);
  const filtersFor = useRef(repository);
  useEffect(() => {
    // A search typed while the first repository loads still applies to it.
    if (filtersFor.current) setFilters(allFixes);
    filtersFor.current = repository;
  }, [repository]);
  const filtered = (repositories ?? []).filter((item) =>
    item.full_name.toLowerCase().includes(query.trim().toLowerCase()),
  );
  const accounts = [
    ...new Set(filtered.map((item) => item.full_name.split("/")[0]!)),
  ];
  const failure = source.connectionError ?? source.repositoryError;
  const state = failure
    ? failedState(failure.message)
    : !connection
      ? "loading"
      : !connection.installations.length
        ? "off"
        : !installation
          ? "refused"
          : !repositories
            ? "loading"
            : !repositories.length && !more
              ? "empty"
              : undefined;
  // Its name takes the place of this once it is known.
  const arriving =
    (!connection && !source.connectionError) || (waiting && !repository);
  const picker =
    arriving && !sourceOpen ? (
      <Button
        variant="secondary"
        className="review-source-trigger"
        aria-label="Loading repositories"
        disabled
      >
        <ServiceLogo service="github" />
        <Pending inline>
          <Placeholder width={72} />
        </Pending>
      </Button>
    ) : connection?.installations.length &&
      (!state || location.number || connection.installations.length > 1) ? (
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
          <ServiceLogo service="github" />
          <span className="review-source-label">
            {repository
              ? repository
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
                  render={<CloseButton aria-label="Close repository menu" />}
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
                    choose(Number(e.target.value));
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
                    .filter((item) => item.full_name.startsWith(account + "/"))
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
            {canConnect && (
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
            )}
          </div>
        </Popover.Content>
      </Popover>
    ) : null;
  return (
    <section className="review-workspace" aria-label="Pull request reviews">
      <header className="review-source">
        <ReviewHeading
          current="fixes"
          request={request}
          source={source}
          load={!location.number}
        />
        {location.number
          ? picker
          : picker && (
              <FixToolbar filters={filters} change={setFilters}>
                {picker}
              </FixToolbar>
            )}
      </header>
      {state !== "off" && restartNotice}
      {!arriving &&
        state &&
        (connection?.configured === false ? (
          <p>GitHub repository access is not configured for this Lux server.</p>
        ) : (
          <ConnectGithub
            place="fixes"
            failed={state === "off" && !!restartNotice}
            state={state}
            canConnect={canConnect}
            account={
              connection?.installations.find(
                (i) => i.installation_id === installation,
              )?.account_login ?? owner
            }
            retry={failure?.retry}
            connect={() =>
              leaveFor(
                workspaceApi("/api/integrations/github/start?returnTo=reviews"),
              )
            }
          />
        ))}
      {error ? (
        <ReadError
          {...error}
          pending={busy}
          retry={() => void nextRepositories()}
        />
      ) : null}
      {arriving ? (
        <Waiting retry={source.retry}>
          <PlaceholderRows label="Loading fixes" />
        </Waiting>
      ) : null}
      {repository && installation > 0 && (
        <ReviewSession
          filters={filters}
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
  filters,
  reviewer,
  canDecide,
  installationId,
  repository,
  number,
  request,
}: {
  filters: typeof allFixes;
  installationId: number;
  reviewer?: { name: string; photo?: string | null };
  repository: string;
  number?: string;
  canDecide: boolean;
  request: RequestFn;
}) {
  // This session is keyed by installation and repository. Moving within its
  // queue keeps drafts, including line comments on earlier revisions.
  const drafts = useReviewDrafts();
  const inQueue = useCallback(
    (url: URL) =>
      url.origin === location.origin &&
      !url.hash &&
      (url.pathname === reviewPath(repository) ||
        url.pathname.startsWith(reviewPath(repository) + "/pull/")),
    [repository],
  );
  useUnsavedChanges(drafts.dirty, inQueue);
  const reads = keptReads(request);
  const keptKey = fixesKey(installationId, repository);
  const [kept] = useState(() => reads.get<KeptFixes>(keptKey));
  const [feed, setFeed] = useState(kept?.feed),
    [bugs, setBugs] = useState<Review[]>(kept?.bugs ?? []);
  // An open fix waits for its current commit and checks. The list does not.
  const [loading, setLoading] = useState(!kept || !!number),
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
  const [examplesOpen, setExamplesOpen] = useState(false);
  const [comparisonPreferences, setComparisonPreferences] = useState(
    defaultComparisonPreferences,
  );
  const [formalReview, setFormalReview] = useState(false);
  const [feedback, setFeedback] = useState(""),
    [busy, setBusy] = useState(false),
    [submitError, setSubmitError] = useState(""),
    [notice, setNotice] = useState("");
  const [refusal, setRefusal] = useState("");
  const warning = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (refusal && !busy) warning.current?.scrollIntoView({ block: "nearest" });
  }, [refusal, busy]);
  const [history, setHistory] = useState<string[]>([]),
    [page, setPage] = useState(kept?.page ?? 1),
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
    receipt = useRef(""),
    loaded = useRef("");
  // A refresh can end after a window opened, so it reads the latest one.
  const decision = useRef(dialog);
  decision.current = dialog;
  const selectedId = number;
  const filtered = bugs.filter((item) => matchesFix(item, filters));
  // Keep the current position when a decision removes the open PR from the filter.
  const navigation = bugs.filter(
    (item) => item.id === selectedId || matchesFix(item, filters),
  );
  const position = useRef<{ id: string; top: number } | null>(null);
  const landing = useRef<HTMLElement>(null);
  // Keep what is on screen for the next visit and for the number beside Fixes.
  useEffect(() => {
    if (!feed || error) return;
    const last = reads.get<KeptFixes>(keptKey);
    const { closed } = feed;
    if (closed) {
      if (last?.bugs.some((item) => item.id === closed.id))
        reads.set(keptKey, {
          ...last,
          bugs: last.bugs.filter((item) => item.id !== closed.id),
        });
    } else if (
      !feed.stale &&
      !feed.expired &&
      (last?.feed !== feed || last.bugs !== bugs || last.page !== page)
    )
      reads.set(keptKey, { feed, bugs, page });
  }, [reads, keptKey, feed, bugs, page, error]);
  useLayoutEffect(() => {
    setRefusal("");
    if (number) {
      window.scrollTo(0, 0);
      setDialog("");
      setExamplesOpen(false);
      setDetailsOpen(false);
    } else if (position.current) {
      const { id, top } = position.current;
      landing.current
        ?.querySelector<HTMLElement>(`[data-review-id="${id}"]`)
        ?.focus({ preventScroll: true });
      window.scrollTo(0, top);
    }
  }, [number]);
  const bug = bugs.find((item) => item.id === selectedId),
    index = navigation.findIndex((item) => item.id === selectedId);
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
        !(target instanceof HTMLElement) ||
        (target !== document.body && !root.current?.contains(target)) ||
        target.isContentEditable ||
        target.closest(
          'input, textarea, select, .fix-tabs, .fix-files, video[controls], audio, [aria-haspopup]:not([aria-haspopup="false"]), [role="slider"], [role="tablist"], [role="combobox"]',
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
    if (!navigationFocus.current && selectedId && position.current)
      root.current
        ?.querySelector<HTMLElement>(".fix-title")
        ?.focus({ preventScroll: true });
  }, [selectedId]);
  useEffect(() => {
    const label = navigationFocus.current;
    // A published fix is read again when it opens, which removes the buttons
    // until the answer arrives.
    if (!label || (bug?.publication && loaded.current !== selectedId)) return;
    navigationFocus.current = null;
    const button = root.current?.querySelector<HTMLButtonElement>(
      `button[aria-label="${label}"]`,
    );
    const target =
      button && !button.disabled
        ? button
        : root.current?.querySelector<HTMLElement>(
            ".review-title h2, .fix-title",
          );
    target?.focus({ preventScroll: true });
  }, [selectedId, loading]);
  useEffect(() => {
    const query = matchMedia("(max-width: 760px)");
    const update = () => setMobile(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  const arriving = useRef(true);
  useEffect(() => {
    root.current?.querySelectorAll("video").forEach((v) => v.pause());
    const first = arriving.current;
    arriving.current = false;
    if (first) void load(1, number, !!kept && !number);
    else if (
      !number &&
      position.current &&
      bugs.length &&
      !feed?.stale &&
      !feed?.closed &&
      !error
    ) {
      setLoading(false);
    } else if (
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
      if (nextPage === 1 && requestedNumber === undefined) {
        const list = await readFixes(request, installationId, repository);
        if (version !== revision.current) return;
        setFeed(list.feed);
        setPage(list.page);
        setBugs(
          order.current.length
            ? arrangeFixes(list.bugs, order.current)
            : list.bugs,
        );
        if (
          currentReview() === opened &&
          !location.pathname.endsWith("/" + repository)
        )
          navigate(reviewPath(repository), true);
        return;
      }
      const value = await request<ReviewFeed>("/api/reviews/search", "POST", {
        installationId,
        repository,
        page: nextPage,
        ...(requestedNumber ? { number: Number(requestedNumber) } : {}),
      });
      if (version !== revision.current) return;
      // A direct lookup checks the current commit. Keep already loaded pages
      // for Back and for navigation past the first page.
      if (
        requestedNumber &&
        page > 1 &&
        !value.stale &&
        !value.closed &&
        !value.expired
      ) {
        const updated = new Map(value.bugs.map((item) => [item.id, item]));
        setBugs((old) => old.map((item) => updated.get(item.id) ?? item));
        setFeed((old) => ({
          ...value,
          hasMore: old?.hasMore ?? value.hasMore,
        }));
        return;
      }
      setFeed(value);
      setPage(nextPage);
      const next = arrangeFixes(
        nextPage === 1
          ? value.bugs
          : [
              ...bugs,
              ...value.bugs.filter((b) => !bugs.some((o) => o.id === b.id)),
            ],
        order.current,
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
      const transient = transientRead(status);
      if (quiet && transient && !lock.current) {
        // Someone is writing or deciding. GitHub is read again on submit, and
        // the next refresh follows once the window closes.
        if (decision.current) return;
        // Keep the comparison readable, but a failed refresh cannot confirm
        // that this commit still passes checks or that we can write.
        setBugs((old) =>
          old.map((item) =>
            item.id === requestedNumber && item.publication
              ? {
                  ...item,
                  checked: false,
                  checksPassed: undefined,
                  checks: undefined,
                  conflicts: undefined,
                  mergeBlocker: undefined,
                  mergeIssue: undefined,
                  canWrite: false,
                  mergeReady: false,
                }
              : item,
          ),
        );
        return;
      }
      if (!transient) {
        reads.forget(keptKey);
        setFeed(undefined);
        setBugs([]);
        setDialog("");
        setDetailsOpen(false);
        setHistory([]);
        setNotice("");
      }
      setError(message);
    } finally {
      if (version === revision.current) {
        loaded.current = requestedNumber || "";
        setLoading(false);
      }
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
    setRefusal("");
    setFormalReview(false);
    setSubmitError("");
    receipt.current = crypto.randomUUID();
    setDialog(next);
  }
  function moveBack() {
    if (!bug) return;
    if (navigation.length <= 1) {
      setNotice("No other fixes match this view.");
      return;
    }
    const next = bugs.filter((b) => b.id !== bug.id).concat(bug);
    order.current = next.map((b) => b.id);
    setBugs(next);
    select(next.find((item) => matchesFix(item, filters))!.id);
    setNotice("Moved to the back of the queue.");
  }
  async function submit() {
    if (
      lock.current ||
      !bug ||
      !writable ||
      unavailable ||
      (dialog === "approve" && !bug.canApprove) ||
      (dialog === "merge" && !canMerge) ||
      ((dialog === "ready" || dialog === "merge") && blocked)
    )
      return;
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
        verification?: "started" | "waiting_for_deploy" | "unavailable";
      }>("/api/reviews/decision", "POST", {
        installationId,
        repository,
        number: Number(bug.id),
        sha: bug.sha,
        targetBranch: feed?.targetBranch,
        action:
          dialog === "changes" && formalReview ? "request_changes" : dialog,
        requestId: receipt.current,
        ...(dialog === "changes" ? { feedback: feedback.trim() } : {}),
      });
      // Also when the person has already left this page.
      const last = reads.get<KeptFixes>(keptKey);
      if (last && (dialog === "merge" || dialog === "deny"))
        reads.set(keptKey, {
          ...last,
          bugs: last.bugs.filter((item) => item.id !== bug.id),
        });
      setHistory((old) => [...old, result.message]);
      setNotice(
        result.verification === "unavailable"
          ? result.message +
              " Verification unavailable. Open the finding to start a check."
          : result.verification === "started"
            ? result.message + " Verifying fix."
            : result.verification === "waiting_for_deploy"
              ? result.message + " Waiting for deployment."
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
      if (dialog === "ready" || dialog === "merge" || dialog === "approve") {
        setDialog("");
        setRefusal((e as Error).message);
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
  const published = !!bug?.publication;
  const writable = canDecide && (!published || !!bug?.canWrite);
  const showDialog =
    dialog &&
    dialog !== "ready" &&
    (writable || dialog === "history" || dialog === "details");
  const unavailable = !bug || busy || loading || !!error;
  const blocked =
    !!bug?.publication &&
    (!bug.checked || !bug.publication.current || !!bug.mergeBlocker);
  const pullState = bug ? reviewStatus(bug, canDecide) : "pending";
  const canMerge =
    !!bug?.evidence && !bug.draft && (!published || pullState === "ready");
  const leading = null;
  const mergeAction = writable && bug && (!published || !bug.draft) && (
    <ControlTooltip label={`Merge to ${feed?.targetBranch || "branch"}`}>
      <ArcButton
        size="sm"
        className="primary-action"
        aria-label={`Merge to ${feed?.targetBranch || "branch"}`}
        variant="primary"
        disabled={unavailable || !canMerge}
        onClick={() => open("merge")}
      >
        <MergedPullIcon />
        {published ? "Merge" : `Merge to ${feed?.targetBranch || "branch"}`}
      </ArcButton>
    </ControlTooltip>
  );
  const trailing = (
    <>
      {(!published || navigation.length > 1 || feed?.hasMore) && (
        <div
          className="review-navigation"
          role="group"
          aria-label="Review navigation"
        >
          {icon(
            "Previous review",
            <Previous />,
            () => select(navigation[index - 1]!.id),
            unavailable || index <= 0,
            "",
            "ArrowLeft",
          )}
          {published && index >= 0 && (
            <span>
              {index + 1} of {navigation.length}
              {feed?.hasMore ? "+" : ""}
            </span>
          )}
          {icon(
            "Next review",
            <Next />,
            () => select(navigation[index + 1]!.id),
            unavailable || index < 0 || index >= navigation.length - 1,
            "",
            "ArrowRight",
          )}
        </div>
      )}
      {writable && bug && (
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
          {bug.canApprove && (
            <ArcButton
              size="sm"
              disabled={unavailable}
              onClick={() => open("approve")}
            >
              <Check /> Approve
            </ArcButton>
          )}
          {bug?.draft && bug.publication ? (
            <ConfirmPopover
              open={dialog === "ready"}
              onOpenChange={(value) => (value ? open("ready") : setDialog(""))}
              busy={busy}
              disabled={unavailable || blocked}
              title={`Mark PR #${bug.id} ready?`}
              description="GitHub may notify reviewers when this draft opens for review."
              action="Mark ready"
              context={
                <div className="decision-context">
                  <PullStatus state="draft" />
                  <span>
                    {repository} · commit {bug.sha.slice(0, 10)}
                  </span>
                </div>
              }
              confirm={() => void submit()}
            >
              <ArcButton
                size="sm"
                className="primary-action"
                disabled={unavailable || blocked}
              >
                Mark ready for review
              </ArcButton>
            </ConfirmPopover>
          ) : (
            !published && mergeAction
          )}
        </div>
      )}
    </>
  );
  const comparison = bug?.evidence ? (
    <ComparisonViewer
      key={`${bug.id}:${bug.sha}`}
      review={bug}
      preferences={comparisonPreferences}
      onPreferencesChange={setComparisonPreferences}
      descriptionOpen={published ? examplesOpen : descriptionOpen}
      onDescriptionOpenChange={published ? setExamplesOpen : setDescriptionOpen}
      onNotice={setNotice}
      leadingActions={leading}
      trailingActions={published ? null : trailing}
      controlsContainer={published ? null : comparisonControls}
    />
  ) : null;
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
  const back = (
    <a
      href={reviewPath(repository)}
      aria-label="Review queue"
      onClick={(event) => {
        if (
          event.button ||
          event.metaKey ||
          event.ctrlKey ||
          event.altKey ||
          event.shiftKey
        )
          return;
        event.preventDefault();
        navigate(reviewPath(repository));
      }}
    >
      <ArrowLeftIcon />
      Reviews
    </a>
  );
  const closed = feed?.closed;
  const stale = feed?.stale;
  const expired = feed?.expired;
  const inactive = closed || stale || expired;
  if (!number || inactive?.id === number)
    return (
      <section
        ref={landing}
        className="review-landing"
        aria-label="Review queue"
        data-review-ready={!loading || undefined}
      >
        {expired && number ? (
          <>
            {back}
            <div className="review-empty">
              <ExpiredReview url={expired.url} />
            </div>
            <UnsentComments drafts={drafts} number={expired.id} />
          </>
        ) : inactive && number ? (
          <>
            {back}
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
            <UnsentComments drafts={drafts} number={inactive.id} />
            {(closed || stale)?.findingId && (
              <a href={`#finding/${(closed || stale)!.findingId}`}>
                View finding
              </a>
            )}
          </>
        ) : (
          <>
            {error ? (
              <>
                <p role="alert">{error}</p>
                <Button onClick={() => void load()}>Try again</Button>
              </>
            ) : null}
            {filtered.length ? (
              <FixQueue
                newestFirst={
                  !feed?.hasMore &&
                  !order.current.length &&
                  filtered.every((item) => item.publication)
                }
                fixes={filtered}
                repository={repository}
                select={(id) => {
                  position.current = { id, top: window.scrollY };
                  select(id);
                }}
              />
            ) : !loading && !error ? (
              <p>
                {bugs.length
                  ? "No fixes match your filters."
                  : "Nothing waiting for review"}
              </p>
            ) : null}
            {loading && !bugs.length && (
              <Waiting retry={() => void load()}>
                <PlaceholderRows label="Loading fixes" />
              </Waiting>
            )}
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
      className={published ? "review-session fix-detail" : "review-session"}
      ref={root}
      data-review-ready={!loading || undefined}
    >
      <header className="review-header">
        {bug?.publication ? (
          <>
            <nav aria-label="Breadcrumb" className="fix-breadcrumb">
              {back} <span aria-hidden="true">/</span>{" "}
              <strong>{repository}</strong>
            </nav>
            <ExternalLink
              className="fix-github"
              href={bug.url}
              aria-label="View on GitHub"
              target="_blank"
              rel="noreferrer"
            >
              <span>View on GitHub</span>
              <OpenIcon />
            </ExternalLink>
          </>
        ) : (
          <>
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
          </>
        )}
        <nav className="review-header-controls" aria-label="Review tools">
          {!published && (
            <div
              className="review-comparison-controls"
              ref={setComparisonControls}
            />
          )}
          <DropdownMenu>
            <ControlTooltip label="More review actions">
              <DropdownMenu.Trigger
                data-ui-tooltip="review-actions-tooltip"
                render={
                  published ? (
                    <Button
                      shape="square"
                      ref={moreTrigger}
                      variant="ghost"
                      aria-label="More review actions"
                    />
                  ) : (
                    <Button
                      ref={moreTrigger}
                      variant="ghost"
                      aria-label="More review actions"
                    />
                  )
                }
              >
                {published ? <MoreIcon /> : "More"}
              </DropdownMenu.Trigger>
            </ControlTooltip>
            <DropdownMenu.Content
              ref={setMoreMenu}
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
              {writable && bug && (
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
        {published && mergeAction}
      </header>
      {refusal && (
        <p role="alert" ref={warning} className="review-notice">
          {refusal}
        </p>
      )}
      <div className="review-body">
        <div className="review-main" role="region" aria-label="Current review">
          {bug?.publication && (
            <div className="fix-intro">
              <h1 className="fix-title" tabIndex={-1}>
                {bug.title} <span>#{bug.id}</span>
              </h1>
              <div className="fix-branches">
                <PullStatus state={pullState} />
                {bug.branch && (
                  <>
                    <span>
                      {bug.author} wants to merge{" "}
                      {bug.commits !== undefined &&
                        bug.commits +
                          (bug.commits === 1 ? " commit" : " commits")}{" "}
                      from
                    </span>
                    <div>
                      <code>{bug.branch}</code>
                      <ArrowRightIcon aria-label="into" aria-hidden={false} />
                      <code>{feed?.targetBranch}</code>
                    </div>
                  </>
                )}
              </div>
              {pullState === "unavailable" ? (
                <p role="status">
                  {!bug.publication.current
                    ? "The published commit changed. Refresh the review."
                    : bug.mergeBlocker}
                </p>
              ) : (
                bug.draft &&
                bug.mergeBlocker && <p role="status">{bug.mergeBlocker}</p>
              )}
            </div>
          )}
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
                {!published && (
                  <ReviewMarkdown>
                    {bug?.evidence?.summary ||
                      "Comparison evidence is missing for this commit."}
                  </ReviewMarkdown>
                )}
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
            <PlaceholderRows label="Loading fix" />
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
          ) : published ? (
            <>
              <FixReview
                drafts={drafts}
                key={[
                  repository,
                  installationId,
                  bug.id,
                  bug.sha,
                  feed!.targetBranch,
                ].join(":")}
                review={bug}
                repository={repository}
                installationId={installationId}
                request={request}
                canWrite={writable && !busy}
                target={feed!.targetBranch}
                onInvalid={() => void load(1, bug.id, true)}
              >
                {comparison}
              </FixReview>
              <footer
                className="review-actions fix-decisions"
                aria-label="Review actions"
              >
                {trailing}
              </footer>
            </>
          ) : !bug.evidence ? (
            <div className="review-empty">
              <h3>Comparison evidence is missing</h3>
              <p>Add before and after evidence for the current commit.</p>
              <a href={bug.url} target="_blank" rel="noreferrer">
                Open pull request
              </a>
            </div>
          ) : (
            comparison
          )}
          {!published && (!bug?.evidence || loading || !!error) && (
            <footer className="review-actions" aria-label="Review actions">
              {leading}
              {trailing}
            </footer>
          )}
        </div>
        {!published && !mobile && queueOpen && (
          <aside className="review-queue" aria-label="Review queue">
            <div className="review-queue-heading">
              <div>
                <h3>Review queue</h3>
                <p>
                  <Readout value={Math.max(0, index + 1)} /> of{" "}
                  <Readout value={bugs.length} />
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
      {!published && mobile && queueOpen && (
        <Dialog.Root
          open
          onOpenChange={(value) => {
            if (!value) setQueueOpen(false);
          }}
        >
          <DialogFrame
            id="review-queue-dialog"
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
            closeDisabled={busy}
            title={
              dialog === "approve"
                ? "Approve this pull request?"
                : dialog === "merge"
                  ? `Merge PR #${bug?.id} into ${feed?.targetBranch}?`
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
                  {dialog === "approve"
                    ? `Approve PR #${bug?.id}, commit ${bug?.sha.slice(0, 10)}, on GitHub.`
                    : dialog === "merge"
                      ? "Lux may run one paid check after merge or deployment."
                      : dialog === "deny"
                        ? `Close PR #${bug?.id}. Its branch and evidence will remain.`
                        : `PR #${bug?.id}, commit ${bug?.sha.slice(0, 10)}`}
                </p>
                {dialog === "merge" && bug && (
                  <div className="decision-context">
                    <PullStatus state={reviewStatus(bug, canDecide)} />
                    <span>
                      {repository} · commit {bug.sha.slice(0, 10)}
                    </span>
                  </div>
                )}
                {dialog === "changes" && (
                  <>
                    <div className="personal-summary">
                      <Avatar
                        label={reviewer?.name || "You"}
                        photo={reviewer?.photo}
                      />
                      {reviewer?.name || "You"}
                    </div>
                    {bug?.canApprove && (
                      <NativeSelect
                        aria-label="Send request to"
                        disabled={busy}
                        value={formalReview ? "github" : "lux"}
                        onChange={(e) => {
                          setFormalReview(e.target.value === "github");
                          receipt.current = crypto.randomUUID();
                        }}
                      >
                        <option value="lux">Ask Lux for a revision</option>
                        <option value="github">
                          Request changes on GitHub
                        </option>
                      </NativeSelect>
                    )}
                    {published && !formalReview && (
                      <p className="hint">Lux may run a paid revision.</p>
                    )}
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
                  <DecisionButton
                    type="button"
                    variant="secondary"
                    disabled={busy}
                    onClick={() => setDialog("")}
                  >
                    Cancel
                  </DecisionButton>
                  <DecisionButton
                    type="submit"
                    variant={dialog === "deny" ? "danger" : "primary"}
                    loading={busy}
                    aria-live="polite"
                  >
                    {busy
                      ? dialog === "merge"
                        ? "Merging…"
                        : "Sending…"
                      : dialog === "approve"
                        ? "Approve"
                        : dialog === "merge"
                          ? `Merge to ${feed?.targetBranch}`
                          : dialog === "deny"
                            ? "Close pull request"
                            : "Send request"}
                  </DecisionButton>
                </div>
              </form>
            )}
          </DialogFrame>
        </Dialog.Root>
      )}
    </div>
  );
}
