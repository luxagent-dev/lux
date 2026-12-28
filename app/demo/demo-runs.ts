import type { Activity, Agent, Finding, Run } from "../../src/domain.ts";
import { siteHost } from "../../src/site.ts";
import { codeUrl, projectRepository } from "../../src/repository-address.ts";
import {
  evidenceRecord,
  track,
  uid,
  type Db,
  type DemoEvidence,
} from "./demo-store.ts";
import type { DemoPage } from "./demo-pages.ts";

// Scripted runs for the demo. A run plays recorded-looking steps on a
// timer; nothing calls a model or opens the target site.

export type Bug = Pick<
  Finding,
  | "title"
  | "severity"
  | "expected"
  | "actual"
  | "steps"
  | "impact"
  | "suggestedFix"
  | "basis"
> & {
  path: string;
  method?: string;
  status?: number;
  page: DemoPage;
  key: string;
  coverage: string;
};
/** A bug that a run found by reading a repository. */
type CodeBug = Omit<Bug, "page" | "coverage" | "method" | "status"> & {
  rootCause: string;
  code: { path: string; startLine: number; lines: string[] }[];
  test?: { path: string; content: string };
};
type Step =
  | {
      tool: "browser";
      action: string;
      path: string;
      label?: string;
      page?: DemoPage;
    }
  | { tool: "http_request"; method: string; path: string; status: number }
  | {
      tool: "coverage";
      key: string;
      description: string;
      status: "planned" | "passed" | "bug";
    }
  | { tool: "read"; message: string }
  | { tool: "candidate"; bug: number }
  | { tool: "verdict"; bug: number }
  | { tool: "phase"; phase: "verify" | "explore" };
type Script = { steps: Step[]; bugs: (Bug | CodeBug)[] };

const checkoutBug: Bug = {
  key: "checkout-saved-address",
  title: "Checkout fails for returning customers",
  severity: "high",
  path: "/checkout",
  method: "POST",
  status: 500,
  page: "shop-checkout-error",
  coverage: "Returning customer places an order with a saved address",
  expected: "Placing the order creates it and opens the confirmation page.",
  actual:
    "POST /api/orders returns 500 and the page shows “We could not place your order.”",
  steps:
    "1. Sign in as a returning customer.\n2. Add any item to the cart and open /checkout.\n3. Choose the saved address.\n4. Click “Place order.”",
  impact: "Customers who use a saved address cannot place an order.",
  suggestedFix:
    "Resolve the saved address to a full shipping address before creating the order.",
  basis:
    "The project notes say returning customers can check out with a saved address.",
};
const linkBug: Bug = {
  key: "docs-signature-link",
  title: "Webhook guide links to a missing page",
  severity: "high",
  path: "/guides/webhooks/verify-signatures",
  status: 404,
  page: "docs-missing",
  coverage: "Every link in the webhooks guide opens a page",
  expected: "“Verify signatures” opens the signature verification guide.",
  actual:
    "The link opens /guides/webhooks/verify-signatures, which returns 404.",
  steps: "1. Open /guides/webhooks.\n2. Click “Verify signatures.”",
  impact: "Readers can’t reach the signature verification guide.",
  suggestedFix: "Point “Verify signatures” to /guides/verify-signatures.",
  basis: "The project notes say every guide link opens a page.",
};
const searchBug: Bug = {
  key: "docs-search-index",
  title: "Search can’t find the rate limits page",
  severity: "medium",
  path: "/search?q=rate+limits",
  status: 200,
  page: "docs-search",
  coverage: "Search finds each reference page",
  expected: "Searching “rate limits” lists /reference/rate-limits.",
  actual: "Search shows “No results,” although /reference/rate-limits exists.",
  steps: "1. Open /search.\n2. Search for “rate limits.”",
  impact: "Readers who search for rate limits get no results.",
  suggestedFix: "Add reference pages to the search index build.",
  basis: "The project notes say search finds every reference page.",
};

const scripts: Record<string, Script> = {
  "shop.example.com": {
    bugs: [checkoutBug],
    steps: [
      {
        tool: "coverage",
        key: "checkout-saved-address",
        description: checkoutBug.coverage,
        status: "planned",
      },
      {
        tool: "coverage",
        key: "order-history",
        description: "Order history lists the new order",
        status: "planned",
      },
      { tool: "browser", action: "navigate", path: "/" },
      { tool: "browser", action: "click", path: "/", label: "Sign in" },
      {
        tool: "browser",
        action: "fill",
        path: "/account/sign-in",
        label: "Email",
        page: "shop-home",
      },
      {
        tool: "browser",
        action: "click",
        path: "/account/sign-in",
        label: "Continue",
        page: "shop-home",
      },
      { tool: "browser", action: "navigate", path: "/cart" },
      { tool: "browser", action: "click", path: "/cart", label: "Check out" },
      {
        tool: "browser",
        action: "select",
        path: "/checkout",
        label: "Shipping address",
        page: "shop-checkout-error",
      },
      {
        tool: "browser",
        action: "click",
        path: "/checkout",
        label: "Place order",
      },
      {
        tool: "http_request",
        method: "POST",
        path: "/api/orders",
        status: 500,
      },
      { tool: "candidate", bug: 0 },
      { tool: "phase", phase: "verify" },
      { tool: "browser", action: "navigate", path: "/checkout" },
      {
        tool: "browser",
        action: "click",
        path: "/checkout",
        label: "Place order",
      },
      {
        tool: "http_request",
        method: "POST",
        path: "/api/orders",
        status: 500,
      },
      { tool: "verdict", bug: 0 },
      { tool: "phase", phase: "explore" },
      {
        tool: "coverage",
        key: "checkout-saved-address",
        description: checkoutBug.coverage,
        status: "bug",
      },
      {
        tool: "browser",
        action: "navigate",
        path: "/orders",
        page: "shop-home",
      },
      {
        tool: "coverage",
        key: "order-history",
        description: "Order history lists the new order",
        status: "passed",
      },
    ],
  },
  "docs.example.com": {
    bugs: [linkBug, searchBug],
    steps: [
      {
        tool: "coverage",
        key: "docs-signature-link",
        description: linkBug.coverage,
        status: "planned",
      },
      {
        tool: "coverage",
        key: "docs-search-index",
        description: searchBug.coverage,
        status: "planned",
      },
      { tool: "browser", action: "navigate", path: "/" },
      { tool: "browser", action: "click", path: "/", label: "Webhooks" },
      { tool: "browser", action: "navigate", path: "/guides/webhooks" },
      {
        tool: "browser",
        action: "click",
        path: "/guides/webhooks",
        label: "Verify signatures",
      },
      {
        tool: "http_request",
        method: "GET",
        path: "/guides/webhooks/verify-signatures",
        status: 404,
      },
      { tool: "candidate", bug: 0 },
      {
        tool: "browser",
        action: "navigate",
        path: "/search",
        page: "docs-search",
      },
      {
        tool: "browser",
        action: "fill",
        path: "/search",
        label: "Search",
        page: "docs-search",
      },
      {
        tool: "browser",
        action: "screenshot",
        path: "/search",
        page: "docs-search",
      },
      { tool: "candidate", bug: 1 },
      { tool: "phase", phase: "verify" },
      {
        tool: "browser",
        action: "navigate",
        path: "/guides/webhooks/verify-signatures",
      },
      { tool: "verdict", bug: 0 },
      {
        tool: "browser",
        action: "navigate",
        path: "/search",
        page: "docs-search",
      },
      {
        tool: "browser",
        action: "fill",
        path: "/search",
        label: "Search",
        page: "docs-search",
      },
      { tool: "verdict", bug: 1 },
      { tool: "phase", phase: "explore" },
      {
        tool: "coverage",
        key: "docs-signature-link",
        description: linkBug.coverage,
        status: "bug",
      },
      {
        tool: "coverage",
        key: "docs-search-index",
        description: searchBug.coverage,
        status: "bug",
      },
    ],
  },
  "app.example.com": {
    bugs: [],
    steps: [
      {
        tool: "coverage",
        key: "display-name",
        description: "Display name change survives a reload",
        status: "planned",
      },
      {
        tool: "coverage",
        key: "email-preferences",
        description: "Email preference change survives a reload",
        status: "planned",
      },
      { tool: "browser", action: "navigate", path: "/settings/profile" },
      {
        tool: "browser",
        action: "fill",
        path: "/settings/profile",
        label: "Display name",
      },
      {
        tool: "browser",
        action: "click",
        path: "/settings/profile",
        label: "Save",
        page: "app-saved",
      },
      {
        tool: "browser",
        action: "reload",
        path: "/settings/profile",
        page: "app-saved",
      },
      {
        tool: "coverage",
        key: "display-name",
        description: "Display name change survives a reload",
        status: "passed",
      },
      {
        tool: "browser",
        action: "select",
        path: "/settings/profile",
        label: "Email updates",
      },
      {
        tool: "browser",
        action: "click",
        path: "/settings/profile",
        label: "Save",
        page: "app-saved",
      },
      { tool: "browser", action: "reload", path: "/settings/profile" },
      {
        tool: "coverage",
        key: "email-preferences",
        description: "Email preference change survives a reload",
        status: "passed",
      },
    ],
  },
};

// The commit that the demo's repository runs read.
const DEMO_COMMIT = "4c1d9e2b7a6f0e3d8c5b2a1f9e8d7c6b5a4f3e2d";
const codeBugs: CodeBug[] = [
  {
    key: "code-discount-twice",
    title: "Editing an order applies its discount twice",
    severity: "high",
    path: "src/orders/update.ts",
    expected: "An edited order keeps its discount of 10%.",
    actual:
      "Each edit takes another 10% off the price that was already reduced.",
    steps:
      "1. Place an order for $100.00 with the code WELCOME10. It costs $90.00.\n2. Change the delivery note and save.\n3. The order now costs $81.00.",
    impact:
      "The store loses money each time a customer or the support team edits an order with a discount.",
    suggestedFix:
      "Start from `order.subtotalCents`, the price before the discount, when `updateOrder` calculates the total.",
    basis: "`createOrder` applies the discount to the subtotal, once.",
    rootCause:
      "`updateOrder` passes `order.totalCents` to `applyDiscount`. That total already has the discount in it.",
    code: [
      {
        path: "src/orders/update.ts",
        startLine: 28,
        lines: [
          "export async function updateOrder(order: Order, changes: OrderChanges) {",
          "  const next = { ...order, ...changes };",
          "  next.totalCents = applyDiscount(order.totalCents, order.discount);",
          "  return orders.save(next);",
          "}",
        ],
      },
      {
        path: "src/orders/create.ts",
        startLine: 41,
        lines: [
          "  const subtotalCents = sum(lines.map((line) => line.cents * line.quantity));",
          "  const totalCents = applyDiscount(subtotalCents, discount);",
        ],
      },
    ],
    test: {
      path: "test/orders/update.test.ts",
      content: `import assert from "node:assert/strict";
import { it } from "vitest";
import { createOrder } from "../../src/orders/create.ts";
import { updateOrder } from "../../src/orders/update.ts";

it("keeps the discount when an order is edited", async () => {
  const order = await createOrder([{ cents: 10000, quantity: 1 }], "WELCOME10");
  const edited = await updateOrder(order, { note: "Leave at the door" });
  assert.equal(
    edited.totalCents,
    9000,
    "Lux finding: Editing an order applies its discount twice",
  );
});
`,
    },
  },
  {
    key: "code-refund-month-end",
    title: "Refunds on the last day of a month are left out of reports",
    severity: "medium",
    path: "src/reports/refunds.ts",
    expected: "The report for a month has every refund of that month.",
    actual: "Refunds made on the last day are missing.",
    steps:
      "1. Refund an order on 31 March at 10:00.\n2. Open the refund report for March.\n3. The refund isn't in it.",
    impact:
      "Monthly totals don't match the payments, so the books need correcting by hand.",
    suggestedFix:
      "Compare with the first moment of the next month: `refund.createdAt < startOfNextMonth`.",
    basis: "The sales report in the same folder includes the last day.",
    rootCause:
      "`lastDay` is midnight at the start of the last day, so every refund later that day is after it.",
    code: [
      {
        path: "src/reports/refunds.ts",
        startLine: 12,
        lines: [
          "  const lastDay = new Date(Date.UTC(year, month + 1, 0));",
          "  return refunds.filter(",
          "    (refund) => refund.createdAt >= firstDay && refund.createdAt <= lastDay,",
          "  );",
        ],
      },
    ],
  },
];
const storefrontCode: Script = {
  bugs: codeBugs,
  steps: [
    { tool: "read", message: "Read the README and the folder structure." },
    {
      tool: "read",
      message: "Read src/orders/create.ts and src/orders/update.ts.",
    },
    { tool: "candidate", bug: 0 },
    { tool: "read", message: "Read every place that calls updateOrder." },
    { tool: "verdict", bug: 0 },
    {
      tool: "read",
      message: "Read src/reports/sales.ts and src/reports/refunds.ts.",
    },
    { tool: "candidate", bug: 1 },
    { tool: "verdict", bug: 1 },
    { tool: "read", message: "Read src/cart. No bug worth reporting." },
  ],
};
// A repository that a visitor adds gets no invented bugs either.
const otherCode: Script = {
  bugs: [],
  steps: [
    { tool: "read", message: "Read the README and the folder structure." },
    {
      tool: "read",
      message: "Read the code that handles input and saves data.",
    },
    {
      tool: "read",
      message: "Read the callers of the code that looked wrong.",
    },
  ],
};

// Sites a visitor adds get a short tour with no invented bugs.
function genericScript(origin: string): Script {
  const site = siteHost(new URL(origin).host);
  return {
    bugs: [],
    steps: [
      {
        tool: "coverage",
        key: "home",
        description: `${site} home page loads`,
        status: "planned",
      },
      {
        tool: "coverage",
        key: "navigation",
        description: "Main navigation opens each page",
        status: "planned",
      },
      { tool: "browser", action: "navigate", path: "/", page: "generic" },
      { tool: "browser", action: "inspect", path: "/", page: "generic" },
      {
        tool: "coverage",
        key: "home",
        description: `${site} home page loads`,
        status: "passed",
      },
      {
        tool: "browser",
        action: "click",
        path: "/",
        label: "Get started",
        page: "generic",
      },
      {
        tool: "browser",
        action: "navigate",
        path: "/pricing",
        page: "generic",
      },
      {
        tool: "browser",
        action: "accessibility",
        path: "/pricing",
        page: "generic",
      },
      {
        tool: "coverage",
        key: "navigation",
        description: "Main navigation opens each page",
        status: "passed",
      },
    ],
  };
}

export function scriptFor(origin: string): Script {
  const repository = projectRepository({ origin });
  if (repository)
    return repository.toLowerCase() === "acme/storefront"
      ? storefrontCode
      : otherCode;
  return scripts[new URL(origin).host] ?? genericScript(origin);
}
export function bugsFor(origin: string) {
  return scriptFor(origin).bugs;
}

const stepMs = 1400;
type Live = {
  timer?: number;
  index: number;
  candidates: Map<number, Finding>;
  // A bug a past run reports after its script's own bugs.
  solved?: Bug;
};
const live = new Map<string, Live>();

export type RunHooks = {
  changed: () => void;
  completed: (run: Run) => void;
};

export function event(
  db: Db,
  run: Run,
  message: string,
  details?: Activity["details"],
) {
  const item: Activity = {
    id: uid(),
    runId: run.id,
    createdAt: new Date().toISOString(),
    message,
    ...(details ? { details } : {}),
  };
  db.events.push(track(db, item));
  return item;
}

export function newRun(db: Db, agent: Agent, extra: Partial<Run> = {}): Run {
  const project = db.projects.find((item) => item.id === agent.projectId)!;
  const now = new Date().toISOString();
  const repository = projectRepository(project);
  const run: Run = {
    id: uid(),
    createdAt: now,
    updatedAt: now,
    agentId: agent.id,
    source: "web",
    snapshot: {
      agent: structuredClone(agent),
      project: structuredClone(project),
    },
    state: "queued",
    phase: "explore",
    actions: 0,
    deadline: Date.now() + agent.maxMinutes * 60_000,
    verifierSessionIds: [],
    model: agent.model,
    execution: "openai_hosted",
    cleanPasses: 0,
    agentReportVersion: 2,
    ...(repository
      ? {
          investigation: {
            repository,
            branch: agent.branch ?? "main",
            commit: DEMO_COMMIT,
          },
        }
      : {}),
    prompts: {
      explore:
        "You are a careful customer testing this application. Stay within the approved scope, record what you observe, and report only bugs you can reproduce.",
      verify:
        "Reproduce the reported finding from a fresh session. Confirm it only when the saved steps show the same failure.",
    },
    ...extra,
  };
  db.runs.push(track(db, run));
  agent.lastRunAt = Date.now();
  return run;
}

function touch(db: Db, run: Run) {
  run.updatedAt = new Date().toISOString();
  db.revision += 1;
}

function addEvidence(
  db: Db,
  run: Run,
  input: Parameters<typeof evidenceRecord>[1],
): DemoEvidence {
  const item = evidenceRecord(run, input);
  db.evidence.push(track(db, item));
  return item;
}

function playStep(db: Db, run: Run, state: Live, step: Step) {
  const origin = run.snapshot.project.origin;
  const script = scriptFor(origin);
  const now = new Date().toISOString();
  if (step.tool === "read") {
    run.actions += 1;
    event(db, run, step.message);
    return;
  }
  if (step.tool === "phase") {
    run.phase = step.phase;
    if (step.phase === "verify") {
      run.state = "verifying";
      run.verifierSessionIds = [
        ...run.verifierSessionIds,
        `sess_${uid().slice(-8)}`,
      ];
      event(db, run, "Verifier started in a new browser session.");
    } else run.state = "running";
    return;
  }
  if (step.tool === "coverage") {
    const existing = db.coverage.find(
      (item) => item.runId === run.id && item.key === step.key,
    );
    const evidenceIds = db.evidence
      .filter((item) => item.runId === run.id)
      .slice(-2)
      .map((item) => item.id);
    if (existing) {
      existing.status = step.status;
      existing.updatedAt = now;
      existing.evidenceIds = step.status === "planned" ? [] : evidenceIds;
    } else
      db.coverage.push(
        track(db, {
          id: uid(),
          runId: run.id,
          createdAt: now,
          updatedAt: now,
          key: step.key,
          description: step.description,
          status: step.status,
          evidenceIds: step.status === "planned" ? [] : evidenceIds,
        }),
      );
    const labels = {
      planned: "Added to test plan",
      passed: "Test passed",
      bug: "Confirmed bug recorded",
    };
    event(db, run, `${labels[step.status]}: ${step.description}`, {
      tool: "coverage",
      phase: run.phase,
      outcome: "recorded",
      description: step.description,
      coverageStatus: step.status,
      evidenceIds: step.status === "planned" ? [] : evidenceIds,
    });
    return;
  }
  if (step.tool === "browser" || step.tool === "http_request") {
    run.actions += 1;
    const url = new URL(step.path, origin).href;
    const evidence =
      step.tool === "browser"
        ? addEvidence(db, run, {
            kind: "browser",
            action: { action: step.action, url },
            observation: {
              url,
              ...(step.label ? { targetLabel: step.label } : {}),
            },
            page: step.page,
            createdAt: now,
          })
        : addEvidence(db, run, {
            kind: "http",
            action: { method: step.method, url },
            observation: {
              url,
              status: step.status,
              body:
                step.status >= 500
                  ? '{"error":"Internal server error"}'
                  : step.status === 404
                    ? "Not found"
                    : "",
            },
            page: undefined,
            createdAt: now,
          });
    if (step.tool === "http_request") evidence.page = undefined;
    // Browser and HTTP evidence appear in the timeline through displayActivity.
    return;
  }
  const bug = script.bugs[step.bug] ?? state.solved!;
  const project = run.snapshot.project;
  const source = run.investigation;
  const surface = source
    ? codeUrl(source.repository, source.branch, bug.path)
    : new URL(bug.path, origin).href;
  const runEvidence = db.evidence.filter((item) => item.runId === run.id);
  const shot =
    "code" in bug
      ? (runEvidence.find((item) => item.observation.url === surface) ??
        addEvidence(db, run, {
          kind: "agent_report",
          action: { action: "Agent report" },
          observation: { url: surface, body: bug.actual },
          createdAt: now,
        }))
      : ([...runEvidence].reverse().find((item) => item.page === bug.page) ??
        addEvidence(db, run, {
          kind: "browser",
          action: { action: "screenshot", url: surface },
          observation: { url: surface },
          page: bug.page,
          createdAt: now,
        }));
  if (step.tool === "candidate") {
    const finding: Finding = {
      id: uid(),
      runId: run.id,
      projectId: project.id,
      createdAt: now,
      updatedAt: now,
      observedAt: now,
      title: bug.title,
      severity: bug.severity,
      surface,
      expected: bug.expected,
      actual: bug.actual,
      basis: bug.basis,
      steps: bug.steps,
      impact: bug.impact,
      suggestedFix: bug.suggestedFix,
      evidenceIds: [
        shot.id,
        ...runEvidence.slice(-2).map((item) => item.id),
      ].filter((id, index, all) => all.indexOf(id) === index),
      status: "candidate",
      fingerprint: bug.key,
      ...("code" in bug && source
        ? {
            rootCause: bug.rootCause,
            sourceCode: bug.code.map(({ path, startLine, lines }) => {
              const endLine = startLine + lines.length - 1;
              return {
                path,
                startLine,
                endLine,
                text: lines.join("\n"),
                url: codeUrl(source.repository, source.commit, path, {
                  startLine,
                  endLine,
                }),
              };
            }),
          }
        : { method: ("method" in bug && bug.method) || "GET" }),
      ...("status" in bug && bug.status
        ? {
            assertion: {
              field: "status",
              operator: "equals",
              value: bug.status,
            },
          }
        : {}),
    };
    db.findings.push(track(db, finding));
    state.candidates.set(step.bug, finding);
    run.candidateId = finding.id;
    event(db, run, `Finding awaiting verification: ${bug.title}`, {
      tool: "candidate",
      phase: run.phase,
      outcome: "recorded",
      description: "This finding has not yet been independently verified.",
      evidenceIds: finding.evidenceIds,
    });
    return;
  }
  const finding = state.candidates.get(step.bug);
  if (!finding) return;
  const root = db.findings.find(
    (item) =>
      item.id !== finding.id &&
      item.projectId === finding.projectId &&
      item.fingerprint === finding.fingerprint &&
      !item.duplicateOf &&
      ["confirmed", "suspected"].includes(item.status),
  );
  finding.verifiedAt = now;
  if (source && "test" in bug && bug.test)
    finding.reproduction = {
      status: "reproduced",
      test: { ...bug.test, directory: ".", runner: "vitest" },
      output: ` FAIL  ${bug.test.path}\nAssertionError: Lux finding: ${bug.title}\n\n- Expected: 9000\n+ Received: 8100\n\n Tests  1 failed (1)`,
      commit: source.commit,
      runId: run.id,
      checkedAt: now,
    };
  finding.verification = source
    ? `Found by reading the code at commit ${source.commit.slice(0, 7)}.${finding.reproduction ? "" : " Lux did not run it."}`
    : "A fresh browser session reproduced the failure with the saved steps.";
  finding.updatedAt = now;
  if (root) {
    finding.status = "duplicate";
    finding.duplicateOf = root.id;
    // A bug seen again after its fix is a regression, as on the real server.
    if (root.queueState === "fixed") finding.regressionOf = root.id;
    finding.duplicateReason = source
      ? "Same bug as an earlier report on this code."
      : "Same failure as an earlier report on this page.";
    root.occurrenceCount = (root.occurrenceCount ?? 1) + 1;
    root.lastObservedAt = now;
    root.latestOccurrenceId = finding.id;
    root.updatedAt = now;
    event(db, run, `Finding duplicate: ${bug.title}`, {
      tool: "verdict",
      phase: run.phase,
      outcome: "recorded",
      description: "This failure matches an earlier report. Lux linked them.",
      evidenceIds: finding.evidenceIds,
    });
  } else {
    finding.status = "confirmed";
    event(db, run, `Finding confirmed: ${bug.title}`, {
      tool: "verdict",
      phase: run.phase,
      outcome: "recorded",
      description: finding.verification,
      evidenceIds: finding.evidenceIds,
    });
  }
}

function finish(db: Db, run: Run, hooks: RunHooks, stopReason: string) {
  const now = new Date().toISOString();
  run.state = "completed";
  run.phase = "explore";
  run.completedAt = now;
  run.stopReason = stopReason;
  run.cleanPasses = 1;
  run.remainingMs = undefined;
  event(db, run, stopReason);
  live.delete(run.id);
  touch(db, run);
  hooks.completed(run);
}

function schedule(db: Db, run: Run, hooks: RunHooks, delay = stepMs) {
  const state = live.get(run.id);
  if (!state) return;
  window.clearTimeout(state.timer);
  state.timer = window.setTimeout(() => advance(db, run, hooks), delay);
}

function advance(db: Db, run: Run, hooks: RunHooks) {
  const state = live.get(run.id);
  if (!state || !["queued", "running", "verifying"].includes(run.state)) return;
  if (run.state === "queued") {
    run.state = "running";
    run.explorerSessionId = `sess_${uid().slice(-8)}`;
    run.sessionId = run.explorerSessionId;
    event(
      db,
      run,
      run.investigation
        ? `Agent started. It reads ${run.investigation.repository} at commit ${run.investigation.commit.slice(0, 7)}.`
        : "Agent started in a hosted browser.",
    );
    touch(db, run);
    hooks.changed();
    schedule(db, run, hooks);
    return;
  }
  const steps = scriptFor(run.snapshot.project.origin).steps;
  const step = steps[state.index];
  if (!step) {
    // A bug that an earlier run reported was found again.
    const found = db.findings.some(
      (item) =>
        item.runId === run.id &&
        ["confirmed", "duplicate"].includes(item.status),
    );
    finish(
      db,
      run,
      hooks,
      run.investigation
        ? found
          ? "Finished reading the code."
          : "Finished reading the code with no bugs found."
        : found
          ? "Testing finished. Cleanup will be verified."
          : "Testing finished with no bugs found.",
    );
    hooks.changed();
    return;
  }
  playStep(db, run, state, step);
  state.index += 1;
  touch(db, run);
  hooks.changed();
  schedule(db, run, hooks);
}

export function startScript(db: Db, run: Run, hooks: RunHooks) {
  live.set(run.id, { index: 0, candidates: new Map() });
  event(db, run, "Run queued.");
  touch(db, run);
  schedule(db, run, hooks, 900);
}

// Plays a whole script at once, for the workspace's past runs. A past run can
// also report one bug its script no longer finds, because it was fixed since.
export function replayScript(db: Db, run: Run, hooks: RunHooks, solved?: Bug) {
  const script = scriptFor(run.snapshot.project.origin);
  const state: Live = { index: 0, candidates: new Map(), solved };
  live.set(run.id, state);
  event(db, run, "Run queued.");
  while (live.has(run.id)) {
    window.clearTimeout(state.timer);
    const extra = script.bugs.length;
    if (
      solved &&
      state.index === script.steps.length &&
      !state.candidates.has(extra)
    ) {
      playStep(db, run, state, { tool: "candidate", bug: extra });
      playStep(db, run, state, { tool: "verdict", bug: extra });
    }
    advance(db, run, hooks);
  }
}

export function pauseScript(db: Db, run: Run) {
  const state = live.get(run.id);
  if (state) window.clearTimeout(state.timer);
  run.state = "paused";
  run.remainingMs = Math.max(0, run.deadline - Date.now());
  event(db, run, "Run paused.");
  touch(db, run);
}

export function resumeScript(db: Db, run: Run, hooks: RunHooks) {
  run.state = run.phase === "verify" ? "verifying" : "running";
  run.deadline = Date.now() + (run.remainingMs ?? 10 * 60_000);
  run.remainingMs = undefined;
  event(db, run, "Run resumed.");
  touch(db, run);
  if (!live.has(run.id)) live.set(run.id, { index: 0, candidates: new Map() });
  schedule(db, run, hooks);
}

export function stopScript(db: Db, run: Run, hooks: RunHooks) {
  const state = live.get(run.id);
  if (state) window.clearTimeout(state.timer);
  live.delete(run.id);
  run.state = "stopping";
  event(db, run, "Stop requested. Cleaning up test resources.");
  touch(db, run);
  window.setTimeout(() => {
    run.state = "stopped";
    run.completedAt = new Date().toISOString();
    run.stopReason = "Stopped by you.";
    for (const finding of db.findings)
      if (finding.runId === run.id && finding.status === "candidate")
        finding.status = "suspected";
    event(db, run, "Run stopped. Cleanup confirmed.");
    touch(db, run);
    hooks.changed();
  }, 1200);
}

export function messageScript(db: Db, run: Run, message: string) {
  event(db, run, `Message sent to the agent: ${message}`);
  touch(db, run);
}

// A fix check reruns the saved steps once and records the result.
export function startFixCheck(
  db: Db,
  run: Run,
  finding: Finding,
  hooks: RunHooks,
  outcome: "fixed" | "still_failing",
) {
  const steps = 3;
  let index = 0;
  const tick = () => {
    if (!["queued", "running", "verifying"].includes(run.state)) return;
    const now = new Date().toISOString();
    if (run.state === "queued") {
      run.state = "verifying";
      run.phase = "verify";
      event(
        db,
        run,
        run.investigation
          ? `Second agent started. It reads ${run.investigation.repository} at commit ${run.investigation.commit.slice(0, 7)}.`
          : "Verifier started in a new browser session.",
      );
    } else if (run.investigation && index < steps) {
      index += 1;
      run.actions += 1;
      if (index < steps)
        event(
          db,
          run,
          index === 1
            ? "Read the code in the report."
            : "Followed the steps through the code.",
        );
      else
        addEvidence(db, run, {
          kind: "agent_report",
          phase: "verify",
          action: { action: "Agent fix check" },
          observation: {
            url: finding.surface,
            body:
              outcome === "fixed"
                ? "The code at this commit gives the expected result."
                : "The code at this commit still gives the wrong result.",
          },
          createdAt: now,
        });
    } else if (index < steps) {
      index += 1;
      run.actions += 1;
      const url = finding.surface;
      addEvidence(db, run, {
        kind: index === steps && finding.method !== "GET" ? "http" : "browser",
        phase: "verify",
        action:
          index === steps && finding.method !== "GET"
            ? { method: finding.method, url }
            : { action: index === 1 ? "navigate" : "click", url },
        observation: {
          url,
          ...(index === steps && finding.assertion
            ? {
                status:
                  outcome === "fixed"
                    ? 200
                    : Number(finding.assertion.value) || 500,
              }
            : {}),
        },
        page:
          outcome === "fixed"
            ? finding.surface.includes("shop.")
              ? "shop-order"
              : finding.surface.includes("search")
                ? "docs-home"
                : "docs-guide"
            : undefined,
        createdAt: now,
      });
    } else {
      const evidence = db.evidence
        .filter((item) => item.runId === run.id)
        .at(-1)!;
      run.fixResult = {
        status: outcome,
        evidenceId: evidence.id,
        observedAt: now,
      };
      run.state = "completed";
      run.completedAt = now;
      run.stopReason =
        outcome === "fixed"
          ? run.investigation
            ? "The code no longer has the bug."
            : "The saved steps no longer reproduce the bug."
          : run.investigation
            ? "The code still has the bug."
            : "The saved steps still reproduce the bug.";
      event(db, run, run.stopReason);
      touch(db, run);
      hooks.completed(run);
      hooks.changed();
      return;
    }
    touch(db, run);
    hooks.changed();
    window.setTimeout(tick, stepMs);
  };
  event(db, run, "Run queued.");
  window.setTimeout(tick, 900);
}
