"use client";

import { useEffect, useState, type ComponentType } from "react";
import {
  AgentIcon,
  AllFindingsIcon,
  BugIcon,
  HistoryIcon,
  PlusIcon,
  PullRequestIcon,
  SearchIcon,
} from "../web/icons.tsx";
import styles from "./homepage.module.css";

// Everything in this window is sample data. Labels and states mirror the
// signed-in workspace so the example shows what customers actually use.

type View = "feed" | "agents" | "reviews" | "runs" | "findings";
type Screen = "home" | "guide" | "missing" | "search" | "errors" | "checkout";
type Fix = "working" | "ready";

type Finding = {
  id: string;
  title: string;
  site: string;
  page: string;
  severity: "High" | "Medium" | "Low";
  impact: string;
  suggestedFix: string;
  expected: string;
  observed: string;
  steps: string;
  screen: Screen;
  url: string;
  reviewed?: boolean;
  fix: { title: string; file: string };
};

const findings: Finding[] = [
  {
    id: "checkout",
    title: "Checkout fails for returning customers",
    site: "shop.example.com",
    page: "/checkout",
    severity: "High",
    impact: "Customers using a saved address cannot place an order.",
    suggestedFix: "Resolve the saved address before creating the order.",
    expected: "An order is created.",
    observed: "Order creation returns 500.",
    steps: "Sign in, select a saved address, and place an order.",
    screen: "checkout",
    url: "/checkout",
    fix: {
      title: "Resolve saved addresses before creating orders",
      file: "app/checkout/create-order.ts",
    },
  },
  {
    id: "link",
    title: "Webhook guide links to a missing page",
    site: "docs.example.com",
    page: "/guides/webhooks",
    severity: "High",
    impact: "Readers can’t reach the signature verification guide.",
    suggestedFix: "Point “Verify signatures” to /guides/verify-signatures.",
    expected: "“Verify signatures” opens the signature verification guide.",
    observed: "The link opens a page that returns 404.",
    steps: "Open /guides/webhooks and click “Verify signatures.”",
    screen: "missing",
    url: "/guides/webhooks/verify-signatures",
    fix: {
      title: "Fix the Verify signatures link",
      file: "content/guides/webhooks.mdx",
    },
  },
  {
    id: "search",
    title: "Search can’t find the rate limits page",
    site: "docs.example.com",
    page: "/search",
    severity: "Medium",
    impact: "Readers searching for rate limits get no results.",
    suggestedFix: "Add reference pages to the search index.",
    expected: "Searching “rate limits” lists /reference/rate-limits.",
    observed: "Search shows “No results,” although the page exists.",
    steps: "Open /search and search for “rate limits.”",
    screen: "search",
    url: "/search?q=rate+limits",
    fix: {
      title: "Add reference pages to the search index",
      file: "scripts/build-search-index.ts",
    },
  },
  {
    id: "copy",
    title: "Copy button copies an empty snippet",
    site: "docs.example.com",
    page: "/reference/errors",
    severity: "Low",
    impact: "Readers paste an empty command.",
    suggestedFix: "Copy the code block text instead of its wrapper.",
    expected: "Copy puts the curl example on the clipboard.",
    observed: "The button shows “Copied,” but the clipboard is empty.",
    steps: "Open /reference/errors and click Copy on the curl example.",
    screen: "errors",
    url: "/reference/errors",
    reviewed: true,
    fix: {
      title: "Copy the code block text, not its wrapper",
      file: "components/code-block.tsx",
    },
  },
];

const agents = [
  {
    name: "Checkout",
    site: "shop.example.com",
    schedule: "After each deployment",
    status: "1 bug found",
  },
  {
    name: "Docs site",
    site: "docs.example.com",
    schedule: "Daily",
    status: "3 bugs found",
  },
  {
    name: "Account settings",
    site: "app.example.com",
    schedule: "Weekly",
    status: "No bugs found",
  },
];

const pastRuns = [
  { agent: "Checkout", result: "1 bug found", when: "Today, 9:12" },
  { agent: "Account settings", result: "No bugs found", when: "Yesterday" },
  { agent: "Docs site", result: "3 bugs found", when: "Yesterday" },
];

type Step = { title: string; url: string; screen: Screen; verifier?: boolean };

const runSteps: Step[] = [
  { title: "Open docs.example.com", url: "/", screen: "home" },
  {
    title: "Open the webhooks guide",
    url: "/guides/webhooks",
    screen: "guide",
  },
  {
    title: "Click “Verify signatures”",
    url: "/guides/webhooks/verify-signatures",
    screen: "missing",
  },
  {
    title: "Search for “rate limits”",
    url: "/search?q=rate+limits",
    screen: "search",
  },
  {
    title: "Reopen the signature link in a new session",
    url: "/guides/webhooks/verify-signatures",
    screen: "missing",
    verifier: true,
  },
  {
    title: "Repeat the search in a new session",
    url: "/search?q=rate+limits",
    screen: "search",
    verifier: true,
  },
];

const navigation: {
  view: View;
  label: string;
  icon: ComponentType<{ size?: number }>;
}[] = [
  { view: "feed", label: "Fixes", icon: BugIcon },
  { view: "agents", label: "Agents", icon: AgentIcon },
  { view: "reviews", label: "Review queue", icon: PullRequestIcon },
  { view: "runs", label: "Runs", icon: HistoryIcon },
  { view: "findings", label: "All findings", icon: AllFindingsIcon },
];

const stepMs = 1300;
const fixMs = 2200;

const reducedMotion = () =>
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;

export default function HomepageDemo() {
  const [view, setView] = useState<View>("feed");
  const [fixes, setFixes] = useState<Record<string, Fix>>({});

  const working = Object.keys(fixes).find((id) => fixes[id] === "working");
  useEffect(() => {
    if (!working) return;
    const timer = window.setTimeout(
      () => setFixes((current) => ({ ...current, [working]: "ready" })),
      reducedMotion() ? 0 : fixMs,
    );
    return () => window.clearTimeout(timer);
  }, [working]);

  const startFix = (id: string) =>
    setFixes((current) => ({ ...current, [id]: "working" }));

  return (
    <div className={styles.window} id="demo">
      <div className={styles.windowBar}>
        <span className={styles.windowDots} aria-hidden="true">
          <span />
          <span />
          <span />
        </span>
        <span>Lux</span>
      </div>
      <div className={styles.app}>
        <nav className={styles.appNav} aria-label="Example workspace">
          <span className={styles.appBrand}>
            <img src="/logo.png" alt="" width={22} height={22} />
            Lux
          </span>
          {navigation.map(({ view: target, label, icon: Icon }) => (
            <button
              key={target}
              type="button"
              aria-current={view === target ? "page" : undefined}
              onClick={() => setView(target)}
            >
              <Icon size={16} />
              {label}
            </button>
          ))}
        </nav>
        <div className={styles.appMain}>
          {view === "feed" ? (
            <FixesView
              fixes={fixes}
              onFix={startFix}
              onReview={() => setView("reviews")}
            />
          ) : view === "agents" ? (
            <AgentsView />
          ) : view === "reviews" ? (
            <ReviewsView fixes={fixes} />
          ) : view === "runs" ? (
            <RunsView />
          ) : (
            <FindingsView />
          )}
        </div>
      </div>
    </div>
  );
}

function FixesView({
  fixes,
  onFix,
  onReview,
}: {
  fixes: Record<string, Fix>;
  onFix: (id: string) => void;
  onReview: () => void;
}) {
  const [status, setStatus] = useState<"needs_review" | "reviewed">(
    "needs_review",
  );
  const [query, setQuery] = useState("");
  const search = query.trim().toLowerCase();
  const items = findings.filter(
    (item) =>
      Boolean(item.reviewed) === (status === "reviewed") &&
      (!search ||
        `${item.title} ${item.site}${item.page}`
          .toLowerCase()
          .includes(search)),
  );
  return (
    <section className={styles.view} aria-label="Fixes">
      <div className={styles.toolbar}>
        <div className={styles.tabs} role="group" aria-label="Fix status">
          {(
            [
              ["needs_review", "Needs review"],
              ["reviewed", "Reviewed"],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              aria-pressed={status === key}
              onClick={() => setStatus(key)}
            >
              {label}
            </button>
          ))}
        </div>
        <label className={styles.search}>
          <SearchIcon size={14} />
          <input
            type="search"
            aria-label="Search fixes"
            placeholder="Search fixes or URLs"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
      </div>
      {items.length === 0 ? (
        <p className={styles.empty}>No fixes match this search.</p>
      ) : (
        items.map((item) => (
          <Report
            key={item.id}
            finding={item}
            fix={fixes[item.id]}
            onFix={() => onFix(item.id)}
            onReview={onReview}
          />
        ))
      )}
    </section>
  );
}

function Report({
  finding,
  fix,
  onFix,
  onReview,
}: {
  finding: Finding;
  fix?: Fix;
  onFix: () => void;
  onReview: () => void;
}) {
  return (
    <article className={styles.report} aria-labelledby={`fix-${finding.id}`}>
      <p className={styles.reportSource}>
        {finding.site}
        {finding.page}
      </p>
      <h3 id={`fix-${finding.id}`}>{finding.title}</h3>
      <p>{finding.impact}</p>
      <p className={styles.badges}>
        <span className={styles.badge}>Verified</span>
        <span className={styles.badge} data-severity={finding.severity}>
          <span className={styles.badgeDot} aria-hidden="true" />
          {finding.severity}
        </span>
      </p>
      <div className={styles.reportFix}>
        <div>
          <h4>Suggested fix</h4>
          <p>{finding.suggestedFix}</p>
        </div>
        {finding.reviewed ? null : (
          <div className={styles.fixPanel} data-state={fix} aria-live="polite">
            {fix === "ready" ? (
              <>
                <span>Draft fix ready</span>
                <button
                  className={styles.secondaryButton}
                  type="button"
                  onClick={onReview}
                >
                  Review fix
                </button>
              </>
            ) : fix === "working" ? (
              <span className={styles.fixWorking}>
                <span className={styles.spinner} aria-hidden="true" />
                Fix in progress
              </span>
            ) : (
              <button
                className={styles.primaryButton}
                type="button"
                onClick={onFix}
              >
                Fix this bug
              </button>
            )}
          </div>
        )}
      </div>
      <figure className={styles.evidence}>
        <figcaption>Saved screenshot</figcaption>
        <Browser
          site={finding.site}
          url={finding.url}
          screen={finding.screen}
          label={`Saved screenshot of ${finding.site}${finding.url}`}
        />
      </figure>
      <div className={styles.comparison}>
        <div>
          <h4>Expected behavior</h4>
          <p>{finding.expected}</p>
        </div>
        <div>
          <h4>Observed behavior</h4>
          <p>{finding.observed}</p>
        </div>
      </div>
      <div>
        <h4>Steps to reproduce</h4>
        <p>{finding.steps}</p>
      </div>
    </article>
  );
}

function AgentsView() {
  return (
    <section className={styles.view} aria-labelledby="agents-title">
      <div className={styles.viewHeading}>
        <h2 id="agents-title">Agents</h2>
        <a className={styles.secondaryButton} href="/sign-up">
          <PlusIcon size={14} />
          Create agent
        </a>
      </div>
      <ul className={styles.rows}>
        {agents.map((agent) => (
          <li key={agent.name}>
            <span className={styles.rowMain}>
              <strong>{agent.name}</strong>
              <span>
                {agent.site} · {agent.schedule}
              </span>
            </span>
            <span className={styles.rowAside}>{agent.status}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function ReviewsView({ fixes }: { fixes: Record<string, Fix> }) {
  const drafts = findings.filter((item) => fixes[item.id] === "ready");
  const copy = findings.find((item) => item.id === "copy")!;
  return (
    <section className={styles.view} aria-labelledby="reviews-title">
      <div className={styles.viewHeading}>
        <h2 id="reviews-title">Review queue</h2>
      </div>
      <ul className={styles.rows}>
        {[...drafts, copy].map((item) => (
          <li key={item.id}>
            <span className={styles.rowMain}>
              <strong>{item.fix.title}</strong>
              <span>
                <code>{item.fix.file}</code> · fixes “{item.title}”
              </span>
            </span>
            <span className={styles.rowAside}>
              {item.id === "copy" ? "Checks passed" : "Draft"}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function RunsView() {
  // -1 before the first step; runSteps.length once the run finishes.
  const [step, setStep] = useState(-1);
  const done = runSteps.length;
  useEffect(() => {
    setStep(reducedMotion() ? done : 0);
  }, [done]);
  useEffect(() => {
    if (step < 0 || step >= done) return;
    const timer = window.setTimeout(() => setStep(step + 1), stepMs);
    return () => window.clearTimeout(timer);
  }, [step, done]);
  const finished = step >= done;
  const seen = runSteps.slice(0, Math.max(0, Math.min(step + 1, done)));
  const current = runSteps[Math.min(Math.max(step, 0), done - 1)]!;
  return (
    <section className={styles.view} aria-labelledby="runs-title">
      <div className={styles.viewHeading}>
        <h2 id="runs-title">Runs</h2>
      </div>
      <div className={styles.liveRun}>
        <div className={styles.liveHeading} aria-live="polite">
          <strong>Docs site</strong>
          {finished ? (
            <span className={styles.liveState}>
              2 bugs verified
              <button
                className={styles.quietButton}
                type="button"
                onClick={() => setStep(0)}
              >
                Run again
              </button>
            </span>
          ) : (
            <span className={styles.liveState}>
              <span className={styles.spinner} aria-hidden="true" />
              Testing
            </span>
          )}
        </div>
        <div className={styles.liveBody}>
          <Browser
            site="docs.example.com"
            url={current.url}
            screen={current.screen}
            label={`Live view of docs.example.com${current.url}`}
          />
          <ol
            className={styles.trace}
            aria-label="Test actions, newest first"
            reversed
          >
            {seen
              .slice()
              .reverse()
              .map((item) => {
                const active = !finished && item === current;
                return (
                  <li
                    key={item.title}
                    aria-current={active ? "step" : undefined}
                  >
                    <span
                      className={active ? styles.spinner : styles.doneDot}
                      aria-hidden="true"
                    />
                    <span>
                      {item.verifier ? (
                        <span className={styles.actor}>Verifier</span>
                      ) : null}
                      {item.title}
                    </span>
                  </li>
                );
              })}
          </ol>
        </div>
      </div>
      <ul className={styles.rows}>
        {pastRuns.map((run) => (
          <li key={`${run.agent}-${run.when}`}>
            <span className={styles.rowMain}>
              <strong>{run.agent}</strong>
              <span>{run.when}</span>
            </span>
            <span className={styles.rowAside}>{run.result}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function FindingsView() {
  return (
    <section className={styles.view} aria-labelledby="findings-title">
      <div className={styles.viewHeading}>
        <h2 id="findings-title">All findings</h2>
      </div>
      <ul className={styles.rows}>
        {findings.map((item) => (
          <li key={item.id}>
            <span className={styles.rowMain}>
              <strong>{item.title}</strong>
              <span>
                {item.site}
                {item.page}
              </span>
            </span>
            <span className={styles.rowAside}>
              <span className={styles.badge} data-severity={item.severity}>
                <span className={styles.badgeDot} aria-hidden="true" />
                {item.severity}
              </span>
              {item.reviewed ? "Reviewed" : "Needs review"}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function Browser({
  site,
  url,
  screen,
  label,
}: {
  site: string;
  url: string;
  screen: Screen;
  label: string;
}) {
  return (
    <div className={styles.browser} role="img" aria-label={label}>
      <div className={styles.urlBar}>
        <span>
          {site}
          {url === "/" ? "" : url}
        </span>
      </div>
      <div className={styles.page} key={screen}>
        <PageBody screen={screen} />
      </div>
    </div>
  );
}

function PageBody({ screen }: { screen: Screen }) {
  if (screen === "checkout")
    return (
      <div className={styles.pageMain}>
        <strong>Complete your order</strong>
        <span className={styles.pageInput}>Saved address · 14 Pine St</span>
        <span className={styles.pageError}>We could not place your order.</span>
      </div>
    );
  if (screen === "missing")
    return (
      <div className={styles.pageCenter}>
        <strong>404</strong>
        <span>This page could not be found.</span>
      </div>
    );
  if (screen === "search")
    return (
      <div className={styles.pageMain}>
        <span className={styles.pageInput}>rate limits</span>
        <span className={styles.pageMuted}>No results</span>
      </div>
    );
  if (screen === "errors")
    return (
      <div className={styles.pageMain}>
        <strong>Errors</strong>
        <span className={styles.codeBlock}>
          <code>curl https://api.example.com/v1/events</code>
          <span>Copied</span>
        </span>
      </div>
    );
  if (screen === "guide")
    return (
      <div className={styles.pageMain}>
        <strong>Webhooks</strong>
        <span className={styles.lines} />
        <span className={styles.pageLink}>Verify signatures</span>
      </div>
    );
  return (
    <div className={styles.pageMain}>
      <strong>Build with Example</strong>
      <span className={styles.lines} />
      <span className={styles.cards}>
        <span>Webhooks</span>
        <span>Errors</span>
        <span>Rate limits</span>
      </span>
    </div>
  );
}
