import { INVESTIGATION_TASK } from "../../src/test-defaults.ts";
import type {
  Activity,
  Agent,
  Coverage,
  Evidence,
  Finding,
  Project,
  Resource,
  Run,
} from "../../src/domain.ts";
import { defaultScope } from "../../src/scope.ts";
import { initialScheduleTime } from "../../src/schedule.ts";
import { DEFAULT_MODEL, type ModelId } from "../../src/models.ts";
import { defaultWorkflow } from "../../src/finding-workflow.ts";
import { pageFor, type DemoPage } from "./demo-pages.ts";
import type { RepairSettings } from "../../src/repair-plan.ts";
import type { PersonalProfile } from "../../src/workspace-inputs.ts";

// The demo keeps one workspace in memory. Every record uses the same
// shapes as the hosted API, so the real dashboard renders it unchanged.

export type DemoEvidence = Evidence & { page?: DemoPage };
export type FindingActivity = {
  id: string;
  findingId: string;
  actorUserId: string;
  actor: string;
  kind: string;
  fromValue?: unknown;
  toValue?: unknown;
  reason?: string;
  createdAt: string;
};
export type Review = {
  number: number;
  repository: string;
  title: string;
  findingId: string;
  branch: string;
  createdAt: string;
  decision?: "approved" | "rejected";
};
export type ProviderKey = {
  id: string;
  provider: "openai" | "anthropic" | "google";
  name: string;
  revision: number;
  suffix: string;
  createdAt: string;
  updatedAt: string;
};
export type Token = {
  id: string;
  name: string;
  scopes: string[];
  created_at: string;
  expires_at: string;
  revoked_at: string | null;
  last_used_at: string | null;
};
export type Webhook = {
  kind: "automation" | "github" | "slack" | "discord";
  target: string;
  mentionId?: string;
  channelName?: string;
  workspaceName?: string;
  oauthManaged?: boolean;
  updatedAt: string;
  lastDeliveryAt?: string;
  lastDeliveryStatus?: "delivered";
};
export type DeploymentRule = {
  id: string;
  installation_id: number;
  repository_id: number;
  repository_name: string;
  agent_id: string;
  environment: string;
  enabled: boolean;
  created_at: string;
};

export type Db = {
  profile?: PersonalProfile;
  revision: number;
  sequence: number;
  projects: Project[];
  agents: Agent[];
  runs: Run[];
  findings: Finding[];
  evidence: DemoEvidence[];
  events: Activity[];
  coverage: Coverage[];
  resources: Resource[];
  order: Map<string, number>;
  activity: FindingActivity[];
  notifications: {
    id: string;
    findingId: string;
    kind: string;
    createdAt: string;
    readAt?: string;
  }[];
  workflow: {
    key: string;
    name: string;
    category: "open" | "done" | "canceled";
  }[];
  views: { id: string; name: string; query: Record<string, unknown> }[];
  team: {
    members: {
      userId: string;
      email: string;
      role: "admin" | "member";
      createdAt: string;
    }[];
    invites: {
      id: string;
      email: string;
      role: "admin" | "member";
      createdAt: string;
      expiresAt: string;
    }[];
  };
  launchDefaults: {
    model: ModelId;
    execution: "openai_hosted";
    maxMinutes: number;
    maxCostCents: number;
    verificationMaxMinutes?: number;
  };
  providerKeys: ProviderKey[];
  defaultKeys: Partial<Record<ProviderKey["provider"], string>>;
  tokens: Token[];
  connections: {
    id: string;
    name: string;
    redirect_uri: string;
    scopes: string[];
    created_at: string;
    expires_at: string;
    revoked_at: string | null;
    last_used_at: string | null;
  }[];
  webhooks: Webhook[];
  costAlert: number | null;
  retentionDays: number;
  limits: { concurrent_runs: number; monthly_cents: number };
  github: {
    installations: {
      installation_id: number;
      account: string;
      created_at: string;
    }[];
    rules: DeploymentRule[];
  };
  linear: {
    connected: boolean;
    links: Record<string, { identifier: string; title: string; url: string }>;
    // Each project's default team for new issues.
    defaults?: Record<string, { id: string; name: string }>;
  };
  jira: {
    connected: boolean;
    links: Record<string, { key: string; url: string }>;
  };
  reviews: Review[];
  files: Record<
    string,
    {
      id: string;
      name: string;
      size: number;
      createdAt: string;
      text: string;
    }[]
  >;
  apiTokens: Record<
    string,
    { name: string; createdAt: string; updatedAt: string }[]
  >;
  logins: Record<string, boolean>;
  credentials: Record<string, string[]>;
  verification: Record<string, { enabled: boolean; maxMinutes: number }>;
  repairs: Record<string, RepairSettings>;
};

let counter = 0;
// Fixed-format UUIDs so the dashboard's route patterns accept them.
export function uid() {
  counter += 1;
  return `d3000000-0000-4000-8000-${counter.toString(16).padStart(12, "0")}`;
}
// Links to the demo hold these numbers. A record that joins the sample data later
// takes its own from another range, so the older ones keep theirs.
const FIRST_ADDED = 0xa00000;
let added = FIRST_ADDED;
export function addedRecords<T>(create: () => T): T {
  const kept = counter;
  counter = added;
  try {
    return create();
  } finally {
    added = counter;
    counter = kept;
  }
}
export const randomId = () => globalThis.crypto?.randomUUID?.() ?? uid();
export const ago = (minutes: number) =>
  new Date(Date.now() - minutes * 60_000).toISOString();

export const owner = "user_demo";

export const repairDefaults = (): RepairSettings => ({
  enabled: false,
  maxMinutes: 10,
  maxCostCents: 100,
  startScript: "dev",
  checkScripts: ["test"],
  sourcePaths: ["src"],
});

function project(
  name: string,
  origin: string,
  notes: string,
  createdAt: string,
): Project {
  return {
    id: uid(),
    createdAt,
    updatedAt: createdAt,
    name,
    origin,
    notes,
    references: [],
    allowLocal: false,
    mcps: [],
  };
}

export function agentRecord(
  input: Partial<Agent> & Pick<Agent, "projectId" | "name" | "task">,
  createdAt = new Date().toISOString(),
): Agent {
  return {
    id: uid(),
    createdAt,
    updatedAt: createdAt,
    model: DEFAULT_MODEL,
    execution: "openai_hosted",
    role: "Customer",
    expectations: [],
    rules: defaultScope(),
    strictBrowserScope: false,
    requireCleanup: false,
    mcpTools: [],
    mode: "first",
    maxFindings: 3,
    maxMinutes: 15,
    maxCostCents: 25,
    scheduleWindow: {
      days: [0, 1, 2, 3, 4, 5, 6],
      start: "00:00",
      end: "24:00",
      maxRunsPerMonth: 30,
    },
    intervalMinutes: 0,
    scheduleTimeZone: "UTC",
    stopOnFinding: false,
    notificationEvents: ["finding.confirmed", "finding.suspected"],
    ...input,
  };
}

export function createDb(): Db {
  // Every new demo starts from the same numbers, so a link opens the same record
  // however often the sample data is made.
  counter = 0;
  added = FIRST_ADDED;
  const shop = project(
    "Storefront",
    "https://shop.example.com",
    "Returning customers can check out with a saved address.",
    ago(60 * 24 * 21),
  );
  const docs = project(
    "Docs",
    "https://docs.example.com",
    "Every guide link opens a page. Search finds every reference page.",
    ago(60 * 24 * 20),
  );
  const account = project(
    "Account",
    "https://app.example.com",
    "",
    ago(60 * 24 * 19),
  );
  // The same store's code. The shop above is its running app.
  const code = addedRecords(() =>
    project(
      "acme/storefront",
      "https://github.com/acme/storefront",
      "",
      ago(60 * 24 * 14),
    ),
  );
  shop.sourceRepository = "acme/storefront";
  const storefront = addedRecords(() =>
    agentRecord(
      {
        projectId: code.id,
        name: "acme/storefront",
        task: INVESTIGATION_TASK,
        maxFindings: 10,
        maxMinutes: 120,
        maxCostCents: 250,
        cronExpression: "0 7 * * 1-5",
        scheduleTimeZone: "America/New_York",
        listOrder: -1,
      },
      ago(60 * 24 * 14),
    ),
  );
  storefront.scheduleWindow.maxRunsPerMonth = 23;
  const checkout = agentRecord(
    {
      projectId: shop.id,
      name: "Checkout",
      task: "Sign in as a returning customer, choose a saved address, and place an order. Check the order confirmation and the order history.",
      listOrder: 0,
    },
    ago(60 * 24 * 21),
  );
  const docsAgent = agentRecord(
    {
      projectId: docs.id,
      name: "Docs site",
      task: "Read the guides like a new developer. Follow every link, run each search, and copy each code sample.",
      cronExpression: "0 9 * * *",
      scheduleTimeZone: "America/New_York",
      listOrder: 1,
    },
    ago(60 * 24 * 20),
  );
  const settings = agentRecord(
    {
      projectId: account.id,
      name: "Account settings",
      task: "Change the display name, email preferences, and password. Check that each change survives a reload.",
      cronExpression: "0 9 * * 1",
      scheduleTimeZone: "America/New_York",
      listOrder: 2,
    },
    ago(60 * 24 * 19),
  );
  docsAgent.scheduleWindow.maxRunsPerMonth = 31;
  settings.scheduleWindow.maxRunsPerMonth = 5;
  for (const agent of [storefront, docsAgent, settings])
    agent.nextRunAt = initialScheduleTime(agent);
  const db: Db = {
    revision: 1,
    sequence: 0,
    projects: [shop, docs, account, code],
    agents: [storefront, checkout, docsAgent, settings],
    runs: [],
    findings: [],
    evidence: [],
    events: [],
    coverage: [],
    resources: [],
    order: new Map(),
    activity: [],
    notifications: [],
    workflow: defaultWorkflow.map((state) => ({ ...state })),
    views: [],
    team: {
      members: [
        {
          userId: "user_demo_maya",
          email: "maya@example.com",
          role: "admin",
          createdAt: ago(60 * 24 * 12),
        },
        {
          userId: "user_demo_jonah",
          email: "jonah@example.com",
          role: "member",
          createdAt: ago(60 * 24 * 9),
        },
      ],
      invites: [],
    },
    launchDefaults: {
      model: DEFAULT_MODEL,
      execution: "openai_hosted",
      maxMinutes: 15,
      maxCostCents: 25,
    },
    providerKeys: [
      {
        id: "openai-team",
        provider: "openai",
        name: "Team key",
        revision: 1,
        suffix: "4f2a",
        createdAt: ago(60 * 24 * 21),
        updatedAt: ago(60 * 24 * 21),
      },
    ],
    defaultKeys: { openai: "openai-team" },
    tokens: [
      {
        id: uid(),
        name: "CI pipeline",
        scopes: ["read", "write", "run"],
        created_at: ago(60 * 24 * 14),
        expires_at: new Date(Date.now() + 60 * 24 * 76 * 60_000).toISOString(),
        revoked_at: null,
        last_used_at: ago(60 * 5),
      },
    ],
    connections: [
      {
        id: uid(),
        name: "Claude Code",
        redirect_uri: "http://localhost:43117/callback",
        scopes: ["read", "write", "run"],
        created_at: ago(60 * 24 * 6),
        expires_at: new Date(Date.now() + 60 * 24 * 84 * 60_000).toISOString(),
        revoked_at: null,
        last_used_at: ago(60 * 3),
      },
    ],
    webhooks: [],
    costAlert: null,
    retentionDays: 30,
    limits: { concurrent_runs: 2, monthly_cents: 10000 },
    github: { installations: [], rules: [] },
    linear: { connected: false, links: {} },
    jira: { connected: false, links: {} },
    reviews: [],
    files: {},
    apiTokens: {},
    logins: {},
    credentials: {},
    verification: {},
    repairs: {},
  };
  return db;
}

// Insertion order stands in for the database sequence that history pages use.
export function track<T extends { id: string }>(db: Db, record: T) {
  db.sequence += 1;
  db.order.set(record.id, db.sequence);
  return record;
}
export const position = (db: Db, id: string) => db.order.get(id) ?? 0;

export function evidenceRecord(
  run: Run,
  input: {
    kind: string;
    phase?: Evidence["phase"];
    action: Record<string, unknown>;
    observation: Evidence["observation"];
    page?: DemoPage;
    createdAt: string;
  },
): DemoEvidence {
  const page = input.page ?? pageFor(String(input.observation.url ?? ""));
  return {
    id: uid(),
    runId: run.id,
    createdAt: input.createdAt,
    phase: input.phase ?? run.phase,
    kind: input.kind,
    action: input.action,
    observation: {
      ...input.observation,
      ...(page ? { hasScreenshot: true } : {}),
    },
    contextId: run.phase === "verify" ? "verifier" : "explorer",
    page,
  };
}
