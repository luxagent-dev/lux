// Every message, card, and form Lux shows inside a third-party app, rendered by
// the same builders that deliver them, from fixed sample data. No network,
// database, or clock reads: the same code always produces the same screens.
import {
  agentSchema,
  projectSchema,
  type Activity,
  type Agent,
  type Coverage,
  type Finding,
  type Project,
  type Resource,
  type Run,
} from "./domain.ts";
import {
  discordModal,
  renderDiscord,
  type DiscordCard,
} from "./discord-components.ts";
import type { CommandResult, RunReport } from "./discord-commands.ts";
import { agentForm, formSections, type FormSection } from "./discord-forms.ts";
import { renderDiscordFinding } from "./discord-finding-presentation.ts";
import {
  discordRunRootComponents,
  discordRunRootContent,
} from "./discord-run-threads.ts";
import { slackRunMessage } from "./slack-run-threads.ts";
import {
  slackActionReply,
  slackChatChoices,
  slackChatHelp,
  slackChatPreview,
} from "./chat-preview.ts";
import type { ChatAgent } from "./chat-run.ts";
import type { FixReview } from "./fix-check.ts";
import { queuedStartView } from "./hosted-runs.ts";

export type ScreenPayload =
  // A message as Discord's API receives it: content and/or components.
  | { kind: "discord-message"; message: Record<string, unknown> }
  // A modal form as Discord's API receives it.
  | { kind: "discord-modal"; modal: Record<string, unknown> }
  // A message as Slack's API receives it: text and optional Block Kit blocks.
  | {
      kind: "slack-message";
      message: { text: string; blocks?: unknown[] };
      ephemeral?: boolean;
    };
export type Screen = {
  id: string;
  integration: "discord" | "slack";
  flow: string;
  title: string;
  // Where the screen appears: a slash command reply, a channel, a thread, a form.
  place: string;
  payload: ScreenPayload;
};
export type ScreenInventory = {
  // Discord shows times in the reader's zone; the inventory pins this clock.
  now: number;
  timeZone: string;
  botName: string;
  screens: Screen[];
};

const NOW = Date.parse("2026-11-18T15:30:00Z");
const ORIGIN = "https://lux.example.com";
const RECEIPT = "screen-inventory-0001";
const MESSAGE_ID = "1300000000000000001";
const MENTION_ID = "1200000000000000001";
const at = (minutesAgo: number) =>
  new Date(NOW - minutesAgo * 60_000).toISOString();

const projectId = "a0000000-0000-4000-8000-000000000001";
const project: Project = {
  ...projectSchema.parse({
    name: "Shop",
    origin: "https://shop.example.com",
    mcps: [
      {
        name: "orders",
        url: "https://mcp.shop.example.com/mcp",
        tools: ["list_orders", "get_order", "refund_order"],
        readOnlyTools: ["list_orders", "get_order"],
      },
    ],
  }),
  id: projectId,
  createdAt: at(60 * 24 * 30),
};
const otherProject: Project = {
  ...projectSchema.parse({ origin: "https://admin.example.com" }),
  id: "a0000000-0000-4000-8000-000000000002",
  createdAt: at(60 * 24 * 20),
};

function agent(id: number, fields: Record<string, unknown>): Agent {
  return {
    ...agentSchema.parse({ projectId, ...fields }),
    id: `b0000000-0000-4000-8000-00000000000${id}`,
    createdAt: at(60 * 24 * 14),
  };
}
const checkout = agent(1, {
  name: "Checkout flow",
  task: "Add two items to the cart, apply a discount code, and check that the order total matches the cart.",
  maxMinutes: 20,
  maxCostCents: 300,
  rules: [
    {
      path: "/cart/*",
      methods: ["GET", "POST"],
      purpose: "test",
      effect: "session",
    },
    {
      path: "/checkout/*",
      methods: ["GET", "POST"],
      purpose: "test",
      effect: "resource",
    },
    {
      path: "/api/orders/*",
      methods: ["GET", "POST", "DELETE"],
      purpose: "test",
      effect: "resource",
    },
    {
      path: "/account/*",
      methods: ["GET"],
      purpose: "support",
      effect: "session",
    },
    {
      path: "/login",
      methods: ["GET", "POST"],
      purpose: "support",
      effect: "session",
    },
    { path: "/search", methods: ["GET"], purpose: "test", effect: "session" },
  ],
  requireCleanup: true,
});
const scheduled = agent(2, {
  name: "Nightly smoke test",
  task: "Open the home page, search for a product, and add it to the cart.",
  maxMinutes: 15,
  maxCostCents: 150,
  maxScheduledMinutes: 600,
  cronExpression: "30 2 * * 1-5",
  scheduleTimeZone: "America/New_York",
});
const vanilla = agent(3, {
  name: "Find any bug",
  mode: "vanilla",
  task: "Look for any bug a customer could hit.",
  maxCostCents: 500,
});

const chatAgent = (source: Agent, limits = true): ChatAgent => ({
  id: source.id,
  name: source.name,
  target: project.origin,
  task: source.task,
  maxMinutes: limits ? source.maxMinutes : 0,
  maxCostCents: limits ? source.maxCostCents : 0,
  revision: "rev-1",
  model: source.model,
  execution: source.execution,
});

function run(id: number, fields: Partial<Run> & Pick<Run, "state">): Run {
  return {
    id: `c0000000-0000-4000-8000-00000000000${id}`,
    createdAt: at(18),
    updatedAt: at(2),
    agentId: checkout.id,
    snapshot: { agent: checkout, project },
    phase: "explore",
    verifierSessionIds: [],
    actions: 64,
    deadline: NOW + 10 * 60_000,
    source: "discord",
    ...fields,
  };
}
const queued = run(1, { state: "queued", actions: 0, updatedAt: at(18) });
const running = run(2, { state: "running", actions: 23 });
const completed = run(3, {
  state: "completed",
  completedAt: at(2),
  stopReason: "Agent finished task",
});
const clean = run(4, {
  state: "completed",
  completedAt: at(2),
  stopReason: "Agent finished task",
});
const failed = run(5, {
  state: "failed",
  actions: 12,
  completedAt: at(4),
  blockers: [
    "The target returned HTTP 503 for every request after login. Lux stopped to avoid retrying against an unavailable app.",
  ],
  error:
    "The target returned HTTP 503 for every request after login. Lux stopped to avoid retrying against an unavailable app.",
});
const blocked = run(6, {
  state: "blocked",
  actions: 9,
  blockers: [
    "The login page asks for a one-time code. Add a test account without two-factor sign-in, then resume.",
  ],
  error:
    "The login page asks for a one-time code. Add a test account without two-factor sign-in, then resume.",
});
const vanillaRun = run(7, {
  state: "completed",
  agentId: vanilla.id,
  snapshot: { agent: vanilla, project },
  completedAt: at(2),
  vanillaResult:
    "Found 1 bug. The discount code field accepts an expired code and shows a lower total, but the charged amount ignores the discount.",
});
const fixCheck = (id: number, fields: Partial<Run> & Pick<Run, "state">) =>
  run(id, {
    actions: 6,
    fixCheck: {
      findingId: "d0000000-0000-4000-8000-000000000001",
      sourceRunId: completed.id,
      assertion: { field: "status", operator: "equals", value: 200 },
      sourceContext: "",
      target: { kind: "http", url: `${project.origin}/cart/discount` },
      steps: [],
    },
    ...fields,
  });
const fixRunning = fixCheck(8, { state: "running" });
const fixPassed = fixCheck(9, {
  state: "completed",
  completedAt: at(1),
  fixResult: { status: "fixed", evidenceId: "e1" },
});

function finding(id: number, fields: Partial<Finding>): Finding {
  return {
    id: `d0000000-0000-4000-8000-00000000000${id}`,
    createdAt: at(6),
    runId: completed.id,
    projectId,
    title: "Order total ignores the applied discount code",
    severity: "high",
    surface: "web",
    expected:
      "The charged total matches the cart total after the 10% discount: $45.00.",
    basis: "The cart page shows the discounted total before checkout.",
    actual: "The cart shows $45.00, but the order confirmation charges $50.00.",
    steps:
      "1. Add the canvas tote and the travel mug to the cart. 2. Apply the code SAVE10. 3. Check out with the test card. 4. Compare the confirmation total with the cart total.",
    impact: "Customers are charged more than the price shown in the cart.",
    suggestedFix:
      "Apply the cart discount in the order service before creating the payment, and use the same total in both places.",
    evidenceIds: ["e0000000-0000-4000-8000-000000000001"],
    status: "confirmed",
    fingerprint: `fingerprint-${id}`,
    ...fields,
  };
}
const totalBug = finding(1, {});
const searchBug = finding(2, {
  title: "Search returns a server error for names with an apostrophe",
  severity: "medium",
  expected: "Searching for “Baker's mug” lists matching products.",
  actual: "The search page returns HTTP 500.",
  impact: "Customers can't find products whose names contain an apostrophe.",
  suggestedFix: "Use a parameterized query for the product search.",
});

const coverage = (states: Coverage["status"][]): Coverage[] =>
  states.map((status, index) => ({
    id: `f0000000-0000-4000-8000-00000000000${index}`,
    createdAt: at(10),
    runId: completed.id,
    key: `check-${index}`,
    description: `Check ${index + 1}`,
    status,
    evidenceIds: [],
  }));
const leftover: Resource = {
  id: "f1000000-0000-4000-8000-000000000001",
  createdAt: at(8),
  runId: failed.id,
  label: "Test order #1042",
  method: "DELETE",
  url: `${project.origin}/api/orders/1042`,
  verifyUrl: `${project.origin}/api/orders/1042`,
  absentStatus: 404,
  identity: "test-user",
  contextId: "ctx",
  phase: "explore",
  state: "pending",
};
const events: Activity[] = [
  "Opened the cart page",
  "Added the canvas tote to the cart",
  "Added the travel mug to the cart",
  "Applied the discount code SAVE10",
  "Checked out with the test card",
  "Compared the confirmation total with the cart total",
  "Reported a bug: the order total ignores the discount",
  "Asked a second agent to confirm the bug",
  "Confirmed the bug with a second checkout",
  "Deleted test order #1042",
].map((message, index) => ({
  id: `aa000000-0000-4000-8000-0000000000${String(index).padStart(2, "0")}`,
  createdAt: at(17 - index),
  runId: running.id,
  message,
  details: {
    tool: "browser",
    phase: "explore",
    outcome: "recorded",
    evidenceIds: [],
  },
}));
const report = (source: Run, fields: Partial<RunReport> = {}): RunReport => ({
  run: source,
  events,
  findings: [],
  coverage: coverage(["passed", "passed", "passed", "bug", "planned"]),
  resources: [],
  worker: { state: "active" },
  cost: { totalEstimatedMicros: 1_840_000, meteringUnknown: false },
  ...fields,
});
const WAITING = queuedStartView(checkout.id, {
  requestedAt: at(1),
  waitingForRunId: running.id,
  waitingForAgentName: scheduled.name,
}).message;
const fixReview: FixReview = {
  findingId: totalBug.id,
  sourceRunId: completed.id,
  name: checkout.name,
  target: project.origin,
  maxMinutes: 10,
  maxCostCents: 100,
  revision: "rev-fix-1",
};

// One or more screens for every Discord card. Adding a card kind without a
// screen fails type checking here.
const discordCards: Record<
  DiscordCard["kind"],
  [title: string, place: string, result: CommandResult][]
> = {
  home: [
    [
      "Home",
      "Reply to /lux",
      { text: "", card: { kind: "home", status: "2 runs in progress." } },
    ],
  ],
  help: [
    [
      "Help",
      "Reply to /lux help",
      {
        text: "Run a saved agent, create one, or review suggested fixes.",
        card: { kind: "help" },
      },
    ],
  ],
  notice: [
    [
      "Notice",
      "Reply after cancelling",
      { text: "Schedule not changed.", card: { kind: "notice" } },
    ],
  ],
  "chat-choices": [
    [
      "Choose an agent",
      "Reply to @Lux find a bug",
      {
        text: "",
        card: {
          kind: "chat-choices",
          agents: [
            chatAgent(checkout),
            chatAgent(scheduled),
            chatAgent(vanilla),
          ],
          messageId: MESSAGE_ID,
          more: false,
        },
      },
    ],
  ],
  "chat-preview": [
    [
      "Review and start",
      "Reply after choosing an agent",
      {
        text: "",
        card: {
          kind: "chat-preview",
          agent: chatAgent(checkout),
          messageId: MESSAGE_ID,
        },
      },
    ],
    [
      "Agent without run limits",
      "Reply after choosing an agent",
      {
        text: "",
        card: {
          kind: "chat-preview",
          agent: chatAgent(checkout, false),
          messageId: MESSAGE_ID,
          chooseAnother: true,
        },
      },
    ],
  ],
  run: [
    [
      "Queued run",
      "Reply after Start run",
      { text: "", runId: queued.id, card: { kind: "run", run: queued } },
    ],
    [
      "Running",
      "Run card after Refresh",
      {
        text: "",
        card: { kind: "run", run: running, report: report(running) },
      },
    ],
    [
      "Completed with bugs",
      "Final message in the run thread",
      {
        text: "",
        card: {
          kind: "run",
          run: completed,
          report: report(completed, {
            findings: [totalBug, searchBug],
            worker: { state: "retired" },
          }),
        },
      },
    ],
    [
      "Completed with no issues",
      "Final message in the run thread",
      {
        text: "",
        card: {
          kind: "run",
          run: clean,
          report: report(clean, {
            coverage: coverage(["passed", "passed", "passed", "passed"]),
            worker: { state: "retired" },
          }),
        },
      },
    ],
    [
      "Completed without a report",
      "Run card from /lux status",
      {
        text: "",
        card: {
          kind: "run",
          run: completed,
          report: undefined,
        },
      },
    ],
    [
      "Blocked",
      "Message in the run thread",
      {
        text: "",
        card: {
          kind: "run",
          run: blocked,
          report: report(blocked),
          mention: MENTION_ID,
        },
      },
    ],
    [
      "Failed",
      "Final message in the run thread",
      {
        text: "",
        card: {
          kind: "run",
          run: failed,
          report: report(failed, {
            findings: [totalBug],
            resources: [leftover],
            worker: { state: "retired" },
          }),
          mention: MENTION_ID,
        },
      },
    ],
    [
      "Assignment result",
      "Final message in the run thread",
      {
        text: "",
        card: {
          kind: "run",
          run: vanillaRun,
          report: report(vanillaRun, {
            findings: [
              { ...totalBug, status: "suspected", runId: vanillaRun.id },
            ],
            coverage: [],
            worker: { state: "retired" },
          }),
        },
      },
    ],
    [
      "Fix check running",
      "Reply after Start verification",
      { text: "", card: { kind: "run", run: fixRunning } },
    ],
    [
      "Fix check passed",
      "Fix check card after Refresh",
      { text: "", card: { kind: "run", run: fixPassed } },
    ],
  ],
  activity: [
    [
      "Run activity",
      "Message in the run thread",
      {
        text: "",
        card: {
          kind: "activity",
          run: running,
          events: events.slice(0, 8),
          page: 0,
          total: events.length,
        },
      },
    ],
  ],
  findings: [
    [
      "Finding",
      "Reply to Open findings",
      {
        text: "",
        card: {
          kind: "findings",
          run: completed,
          finding: totalBug,
          page: 0,
          total: 2,
        },
      },
    ],
    [
      "No findings",
      "Reply to Open findings",
      {
        text: "",
        card: { kind: "findings", run: clean, page: 0, total: 0 },
      },
    ],
  ],
  "fix-review": [
    [
      "Verify fix",
      "Reply to Verify fix",
      { text: "", card: { kind: "fix-review", review: fixReview } },
    ],
  ],
  projects: [
    [
      "Projects",
      "Reply to /lux projects",
      {
        text: "",
        card: { kind: "projects", projects: [project, otherProject] },
      },
    ],
  ],
  agents: [
    [
      "Agents",
      "Reply to Run an agent",
      {
        text: "",
        card: {
          kind: "agents",
          agents: [checkout, scheduled, vanilla],
          page: 0,
          total: 3,
        },
      },
    ],
  ],
  agent: [
    [
      "Agent",
      "Reply after choosing an agent",
      {
        text: "",
        card: { kind: "agent", agent: checkout, origin: project.origin },
      },
    ],
  ],
  runs: [
    [
      "Recent runs",
      "Reply to Runs",
      {
        text: "",
        card: {
          kind: "runs",
          runs: [running, completed, failed, blocked, clean].map((item) => ({
            id: item.id,
            state: item.state,
            createdAt: item.createdAt,
            agentName: item.snapshot.agent.name,
          })),
          page: 0,
          total: 12,
        },
      },
    ],
    [
      "No matching runs",
      "Reply to Find a run",
      {
        text: "",
        card: {
          kind: "runs",
          query: {
            query: "billing",
            date: "2026-11-17",
            timeZone: "UTC",
            page: 0,
          },
          queryId: "query-1",
          runs: [],
          page: 0,
          total: 0,
        },
      },
    ],
  ],
  settings: [
    [
      "Settings sections",
      "Reply to Advanced settings",
      {
        text: "",
        card: {
          kind: "settings",
          agent: checkout,
          project,
          section: "menu",
          page: 0,
        },
      },
    ],
    [
      "Scope rules",
      "Reply to the Scope section",
      {
        text: "",
        card: {
          kind: "settings",
          agent: checkout,
          project,
          section: "rules",
          page: 0,
        },
      },
    ],
    [
      "MCP tools",
      "Reply to the MCP tools section",
      {
        text: "",
        card: {
          kind: "settings",
          agent: checkout,
          project,
          section: "tools",
          page: 0,
        },
      },
    ],
  ],
  "schedule-review": [
    [
      "Review schedule",
      "Reply after saving a schedule",
      {
        text: "",
        card: {
          kind: "schedule-review",
          review: {
            agent: scheduled,
            target: project.origin,
            reviewId: "review-1",
            base: "base-1",
            revision: "rev-1",
            nextRuns: [
              Date.parse("2026-11-19T07:30:00Z"),
              Date.parse("2026-11-20T07:30:00Z"),
              Date.parse("2026-11-23T07:30:00Z"),
            ],
            wasEnabled: false,
          },
        },
      },
    ],
  ],
  "default-model": [
    [
      "Default model",
      "Reply to Default model",
      { text: "", card: { kind: "default-model", model: "gpt-6.2-sol" } },
    ],
  ],
  "default-model-draft": [
    [
      "Provider changed",
      "Default model after choosing a new provider",
      {
        text: "",
        card: {
          kind: "default-model-draft",
          selection: { state: "needs-model", provider: "anthropic" },
        },
      },
    ],
  ],
  keys: [
    [
      "Billing keys",
      "Reply to Billing keys",
      {
        text: "",
        card: {
          kind: "keys",
          keys: [
            {
              provider: "openai",
              id: "team",
              name: "Team key",
              isDefault: true,
            },
            {
              provider: "openai",
              id: "personal",
              name: "Personal key",
              isDefault: false,
            },
            {
              provider: "anthropic",
              id: "claude",
              name: "Claude key",
              isDefault: true,
            },
          ],
        },
      },
    ],
  ],
};

// Every agent settings form. Adding a section without a screen fails type checking.
const settingsForms: Record<FormSection, string> = {
  basics: "Name, role, and task",
  instructions: "Instructions",
  model: "Model and execution",
  guardrails: "Guardrails",
  budget: "Run limits",
  rule: "Scope rule",
  tools: "MCP tool permissions",
  schedule: "Interval and windows",
  timing: "Schedule",
  schedule_limits: "Schedule limits",
  clis: "CLIs",
  files: "Files",
  notifications: "Notifications",
};

const json = (value: unknown) =>
  JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
const discordMessage = (message: unknown): ScreenPayload => ({
  kind: "discord-message",
  message: json(message),
});
const discordForm = (modal: { toJSON(): unknown }): ScreenPayload => ({
  kind: "discord-modal",
  modal: json(modal.toJSON()),
});
const slack = (
  message: { text: string; blocks?: unknown[] },
  ephemeral = false,
): ScreenPayload => ({ kind: "slack-message", message, ephemeral });

function discordScreens(): Screen[] {
  const screens: Screen[] = [];
  const add = (
    flow: string,
    title: string,
    place: string,
    payload: ScreenPayload,
  ) =>
    screens.push({
      id: `discord-${flow}-${title}`
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/-$/, ""),
      integration: "discord",
      flow,
      title,
      place,
      payload,
    });
  const card = (flow: string, kind: DiscordCard["kind"], index = 0) => {
    const [title, place, result] = discordCards[kind][index]!;
    add(
      flow,
      title,
      place,
      discordMessage(renderDiscord(result, ORIGIN, RECEIPT)),
    );
  };

  card("Home", "home");
  card("Home", "help");
  card("Home", "notice");

  card("Start a run", "agents");
  card("Start a run", "agent");
  card("Start a run", "chat-choices");
  card("Start a run", "chat-preview", 0);
  card("Start a run", "chat-preview", 1);
  card("Start a run", "run", 0);
  add(
    "Start a run",
    "Waiting for another run",
    "Reply to Start run while another run uses the same app",
    discordMessage(
      renderDiscord(
        { text: `${WAITING}\n${ORIGIN}/#agent/${checkout.id}` },
        ORIGIN,
        RECEIPT,
      ),
    ),
  );

  const thread = "Run thread";
  add(
    thread,
    "Channel message, queued",
    "Opens the run thread",
    discordMessage({
      content: discordRunRootContent("queued", queued, ORIGIN),
      components: discordRunRootComponents(queued, ORIGIN),
    }),
  );
  add(
    thread,
    "Channel message, running",
    "The same message, edited",
    discordMessage({
      content: discordRunRootContent("running", running, ORIGIN),
      components: discordRunRootComponents(running, ORIGIN),
    }),
  );
  card(thread, "activity");
  card(thread, "run", 1);
  add(
    thread,
    "Channel message, finished",
    "The same message, edited when the run ends",
    discordMessage({
      content: discordRunRootContent("outcome", completed, ORIGIN, [
        totalBug,
        searchBug,
      ]),
      components: discordRunRootComponents(completed, ORIGIN),
    }),
  );
  card(thread, "run", 2);
  card(thread, "run", 3);
  card(thread, "run", 5);
  card(thread, "run", 6);
  card(thread, "run", 7);

  const findingFlow = "Findings and fix checks";
  add(
    findingFlow,
    "New finding",
    "Channel message that opens the finding thread",
    discordMessage(
      renderDiscordFinding(totalBug, completed, ORIGIN, "summary", {
        mentionId: MENTION_ID,
      }),
    ),
  );
  add(
    findingFlow,
    "Finding details",
    "First message in the finding thread",
    discordMessage(
      renderDiscordFinding(totalBug, completed, ORIGIN, "detail", {
        imageName: "evidence.png",
      }),
    ),
  );
  card(findingFlow, "findings", 0);
  card(findingFlow, "findings", 1);
  card(findingFlow, "fix-review");
  card(findingFlow, "run", 8);
  card(findingFlow, "run", 9);

  const browse = "Browse runs";
  card(browse, "runs", 0);
  add(
    browse,
    "Find a run",
    "Form from Find a run",
    discordForm(discordModal("find-runs")),
  );
  card(browse, "runs", 1);
  card(browse, "run", 4);
  card(browse, "projects");
  add(
    browse,
    "Send instruction",
    "Form from Send instruction",
    discordForm(discordModal("message", running.id)),
  );

  const settings = "Agent settings";
  add(
    settings,
    "Create agent",
    "Form from Create agent",
    discordForm(discordModal("create")),
  );
  card(settings, "settings", 0);
  card(settings, "settings", 1);
  card(settings, "settings", 2);
  for (const section of formSections)
    add(
      settings,
      settingsForms[section],
      "Settings form",
      discordForm(
        agentForm(section, section === "timing" ? scheduled : checkout),
      ),
    );
  card(settings, "schedule-review");

  const account = "Account";
  card(account, "default-model");
  card(account, "default-model-draft");
  card(account, "keys");
  add(
    account,
    "Limits",
    "Form from Limits",
    discordForm(
      discordModal("limits", undefined, undefined, {
        limits: { concurrent_runs: 2, monthly_cents: 10000 },
        allowance: { concurrent_runs: 5, monthly_cents: 30000 },
      }),
    ),
  );
  return screens;
}

function slackScreens(): Screen[] {
  const screens: Screen[] = [];
  const add = (
    flow: string,
    title: string,
    place: string,
    payload: ScreenPayload,
  ) =>
    screens.push({
      id: `slack-${flow}-${title}`
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/-$/, ""),
      integration: "slack",
      flow,
      title,
      place,
      payload,
    });
  const start = "Start a run";
  add(start, "Help", "Reply to @Lux help", slack({ text: slackChatHelp }));
  add(
    start,
    "Choose an agent",
    "Reply to @Lux find a bug",
    slack(
      slackChatChoices(
        [chatAgent(checkout), chatAgent(scheduled), chatAgent(vanilla)],
        MESSAGE_ID,
      ),
    ),
  );
  add(
    start,
    "Review and start",
    "Reply after choosing an agent",
    slack(slackChatPreview(chatAgent(checkout), MESSAGE_ID)),
  );
  add(
    start,
    "Agent without run limits",
    "Reply after choosing an agent",
    slack(slackChatPreview(chatAgent(checkout, false), MESSAGE_ID)),
  );
  add(
    start,
    "Run queued",
    "Replaces the preview after Start run",
    slack(
      slackActionReply({
        kind: "started",
        link: `${ORIGIN}/#run/${queued.id}`,
      }),
    ),
  );
  add(
    start,
    "Waiting for another run",
    "Replaces the preview when another run uses the same app",
    slack(
      slackActionReply({
        kind: "waiting",
        waiting: WAITING,
        link: `${ORIGIN}/#agent/${checkout.id}`,
      }),
    ),
  );
  add(
    start,
    "Cancelled",
    "Replaces the preview after Cancel",
    slack(slackActionReply({ kind: "canceled" })),
  );

  const thread = "Run thread";
  add(
    thread,
    "Channel message, queued",
    "Opens the run thread",
    slack({
      text: slackRunMessage({ stage: "queued", run: queued, origin: ORIGIN }),
    }),
  );
  add(
    thread,
    "Channel message, running",
    "The same message, edited",
    slack({
      text: slackRunMessage({ stage: "running", run: running, origin: ORIGIN }),
    }),
  );
  add(
    thread,
    "Blocked",
    "Reply in the run thread",
    slack({
      text: slackRunMessage({
        stage: "blocked",
        run: blocked,
        origin: ORIGIN,
        mentionId: "U012ABCDEF",
      }),
    }),
  );
  const cost = { totalEstimatedMicros: 1_840_000, meteringUnknown: false };
  add(
    thread,
    "Completed with bugs",
    "Reply in the run thread",
    slack({
      text: slackRunMessage({
        stage: "final",
        run: completed,
        origin: ORIGIN,
        mentionId: "U012ABCDEF",
        findings: [totalBug, searchBug],
        cost,
      }),
    }),
  );
  add(
    thread,
    "Completed with no issues",
    "Reply in the run thread",
    slack({
      text: slackRunMessage({
        stage: "final",
        run: clean,
        origin: ORIGIN,
        findings: [],
        cost,
      }),
    }),
  );
  add(
    thread,
    "Failed",
    "Reply in the run thread",
    slack({
      text: slackRunMessage({
        stage: "final",
        run: failed,
        origin: ORIGIN,
        mentionId: "U012ABCDEF",
        findings: [],
        cost,
      }),
    }),
  );
  add(
    thread,
    "Assignment result",
    "Reply in the run thread",
    slack({
      text: slackRunMessage({
        stage: "final",
        run: vanillaRun,
        origin: ORIGIN,
        findings: [{ ...totalBug, status: "suspected" }],
        cost,
      }),
    }),
  );

  const fix = "Fix checks";
  add(
    fix,
    "Fix check started",
    "Reply only you can see, after Verify fix",
    slack(
      slackActionReply({
        kind: "fix-started",
        link: `${ORIGIN}/#run/${fixRunning.id}`,
      }),
      true,
    ),
  );
  add(
    fix,
    "Fix check couldn't start",
    "Reply only you can see, after Verify fix",
    slack(slackActionReply({ kind: "fix-unavailable" }), true),
  );
  return screens;
}

export function integrationScreens(): ScreenInventory {
  const screens = [...discordScreens(), ...slackScreens()];
  const ids = new Set(screens.map((screen) => screen.id));
  if (ids.size !== screens.length)
    throw new Error(
      "Each integration screen needs a unique title in its flow.",
    );
  return { now: NOW, timeZone: "UTC", botName: "Lux", screens };
}
