import { fixChoices, type FixChoice } from "./repair-rules.ts";
import { modelInput } from "./model-input.ts";
import { base64Bytes, LEGACY_SCREENSHOT_BYTES } from "./screenshot-budget.ts";
import { normalizeTotpSecret } from "./totp.ts";
import { bugAlertEvents } from "./bug-alerts.ts";
import type { AdmissionReason } from "./admission-view.ts";
import { httpUrl } from "./http-url.ts";
import { githubIssueRepositorySchema } from "./github-issue-inputs.ts";
import {
  projectRepository,
  repositoryAt,
  repositoryUrl,
  sameProjectOrigin,
} from "./repository-address.ts";
export { httpUrl } from "./http-url.ts";
import type { VerificationSettings } from "./verification-settings.ts";
import { agentBrief, MAX_AGENT_BRIEF_LENGTH } from "./agent-brief.ts";
import { providerKeyIdSchema } from "./provider-key-inputs.ts";
import type { NativeCheck } from "./native-execution.ts";
import type {
  RepairPlan,
  RepairResult,
  RepairSettings,
} from "./repair-plan.ts";
import {
  HTTP_METHODS,
  defaultScope,
  ruleSchema,
  loginScopeError,
} from "./scope.ts";
import { MAX_RUN_MINUTES } from "./run-limits.ts";
export { ruleSchema } from "./scope.ts";
import type { AttachmentSelection } from "./finding-report.ts";
import * as z from "zod";
import { createHash } from "node:crypto";
import { softwarePlanSchema } from "./software-plan.ts";
import { validateSchedule } from "./schedule-validation.ts";
import { DEFAULT_AGENT_NAME, DEFAULT_TEST } from "./test-defaults.ts";

import { modelProvider } from "./models.ts";
import { EXECUTION_IDS } from "./execution.ts";
import { UserError } from "./user-error.ts";
export { DEFAULT_MODEL as MODEL } from "./models.ts";
export { UserError };
// Another agent's unfinished run overlaps this scope. Manual starts wait for it.
export class ScopeConflictError extends UserError {
  readonly runId: string;
  readonly agentName: string;
  constructor(runId: string, agentName: string) {
    super(
      `This scope overlaps with ${agentName}. Stop run ${runId} or narrow the assignment.`,
      409,
    );
    this.runId = runId;
    this.agentName = agentName;
  }
}
export function ensure(
  condition: unknown,
  message: string,
  status = 400,
): asserts condition {
  if (!condition) throw new UserError(message, status);
}
export const evidenceRetentionSchema = z
  .object({ days: z.number().int().min(1).max(365) })
  .strict();
const short = z.string().trim().min(1).max(200);
export const loginCredentialsSchema = z
  .object({
    username: z.string().trim().min(1).max(320),
    password: z.string().min(1).max(1024),
    // Authenticator app secret; runs type the current code with {{login:totp}}.
    totpSecret: z
      .string()
      .max(1024)
      .transform((value, ctx) => {
        const secret = normalizeTotpSecret(value);
        if (!secret)
          ctx.addIssue({
            code: "custom",
            message:
              "Use the authenticator setup key or otpauth:// link the site shows.",
          });
        return secret ?? z.NEVER;
      })
      .optional(),
  })
  .strict();
export type LoginCredentials = z.infer<typeof loginCredentialsSchema>;
// A full login, or only totpSecret to add an authenticator to the saved one.
export const loginUpdateSchema = loginCredentialsSchema
  .partial({ username: true, password: true })
  .refine(
    (value) =>
      (value.username === undefined) === (value.password === undefined) &&
      (value.username !== undefined || value.totpSecret !== undefined),
    "Supply username and password, or only totpSecret to add it to the saved login.",
  );
// A saved API token as a run receives it. Hosted browser runtimes receive the
// provider's placeholder as value; the provider substitutes the secret.
export type RunApiToken = { name: string; hosts: string[]; value: string };
const originUrl = httpUrl.transform((u) => new URL(u).origin);
const projectOriginUrl = httpUrl
  .transform((u) => {
    const repository = repositoryAt(u);
    return repository ? repositoryUrl(repository) : new URL(u).origin;
  })
  .describe(
    "What the project's agents work on: the address of a running app, or a public GitHub repository such as https://github.com/owner/repository. For a repository, agents read its code and need no running app.",
  );
// Whether agents may keep what they create. shared (the default): clean up.
// dedicated: the account exists for testing, so keep and reuse test data.
export const testAccountSchema = z
  .enum(["shared", "dedicated"])
  .describe(
    "shared (default): agents clean up what they create. dedicated: the account is only for testing, so agents create what they need and keep it for later runs.",
  );
const sourceRepositorySchema = githubIssueRepositorySchema
  .nullable()
  .describe(
    "The product's public GitHub repository, as owner/repository or its URL. Bug hunts read this code first to choose what to test, then prove each bug on the live product. Private repositories are not supported. Use null to remove it.",
  );
export const uniqueMcpConnectionNames = (
  connections: readonly { name: string }[],
) => new Set(connections.map(({ name }) => name)).size === connections.length;
// The connections that offer a tool this agent selected.
export const selectedMcpConnections = <
  T extends { name: string; tools: readonly string[] },
>(
  connections: readonly T[],
  mcpTools: readonly string[],
) =>
  connections.filter((connection) =>
    connection.tools.some((tool) =>
      mcpTools.includes(`${connection.name}/${tool}`),
    ),
  );
export const duplicateMcpConnectionMessage =
  "Use each MCP connection name once.";
const mcpConnectionsSchema = z
  .array(
    z.object({
      name: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/),
      url: httpUrl,
      apiToken: z
        .string()
        .regex(/^[A-Za-z0-9][A-Za-z0-9 _-]{0,79}$/)
        .optional()
        .describe(
          "Name of a saved API token that lists this connection's host. Lux sends it as a Bearer token.",
        ),
      tools: z.array(short).max(50),
      readOnlyTools: z.array(short).max(50).default([]),
    }),
  )
  .max(10);
export const projectSchema = z.object({
  name: z.string().trim().max(200).default(""),
  origin: projectOriginUrl,
  notes: z.string().max(20000).default(""),
  references: z.array(httpUrl).max(5).default([]),
  allowLocal: z.boolean().default(false),
  // Absent means shared, including projects saved before this setting.
  testAccount: testAccountSchema.optional(),
  sourceRepository: sourceRepositorySchema.optional(),
  mcps: mcpConnectionsSchema
    .refine(uniqueMcpConnectionNames, duplicateMcpConnectionMessage)
    .default([]),
});
// A saved project can have connections that share a name, from before names had
// to differ. editProject applies that rule when an edit changes them.
export const savedProjectSchema = projectSchema.extend({
  mcps: mcpConnectionsSchema.default([]),
});
// Change only the supplied project fields. Name, notes and references apply to
// later runs at any time; origin, private network access and MCP servers
// decide what agents can reach, so they change only while the project is idle.
export const projectPatchSchema = z
  .object({
    name: z.string().trim().max(200),
    origin: projectOriginUrl,
    notes: z.string().max(20000),
    references: z.array(httpUrl).max(5),
    allowLocal: z.boolean(),
    testAccount: testAccountSchema,
    sourceRepository: sourceRepositorySchema,
    mcps: mcpConnectionsSchema,
  })
  .partial()
  .strict()
  .refine(
    (patch) => Object.keys(patch).length > 0,
    "Supply a field to change.",
  );
export { projectRevision } from "./project-revision.ts";
export const projectAccessFields = ["origin", "allowLocal", "mcps"] as const;
// Anyone can write in a public repository, so nothing it could misuse may be
// connected to a project that reads one.
export function requireRepositoryProject(
  project: Pick<
    z.infer<typeof projectSchema>,
    "origin" | "allowLocal" | "mcps"
  >,
) {
  ensure(
    !projectRepository(project) ||
      (!project.allowLocal && !project.mcps.length),
    "A repository project can't use private network access or MCP connections.",
  );
}
export function prepareProject(
  project: z.infer<typeof projectSchema>,
  existing: readonly { name: string; origin: string }[],
) {
  requireRepositoryProject(project);
  ensure(
    !existing.some(({ origin }) => sameProjectOrigin(origin, project.origin)),
    `A project already exists for this ${projectRepository(project) ? "repository" : "application URL"}.`,
    409,
  );
  const used = new Set(existing.map(({ name }) => name.toLowerCase()));
  const base = (
    project.name ||
    projectRepository(project) ||
    project.origin
  ).slice(0, 200);
  if (!used.has(base.toLowerCase())) return { ...project, name: base };
  for (let number = 2; number <= used.size + 2; number++) {
    const suffix = ` (${number})`;
    const name = `${base.slice(0, 200 - suffix.length)}${suffix}`;
    if (!used.has(name.toLowerCase())) return { ...project, name };
  }
  return project;
}
export const scheduleWindowSchema = z
  .object({
    days: z
      .array(z.number().int().min(0).max(6))
      .min(1)
      .max(7)
      .refine(
        (days) => new Set(days).size === days.length,
        "Select each day once.",
      )
      .default([0, 1, 2, 3, 4, 5, 6]),
    start: z
      .string()
      .regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/)
      .default("00:00"),
    end: z
      .string()
      .regex(/^(?:(?:[01]\d|2[0-3]):[0-5]\d|24:00)$/)
      .default("24:00"),
    maxRunsPerMonth: z.number().int().min(1).max(1000).default(30),
  })
  .refine(
    (window) => window.start !== window.end,
    "Start and end times must differ.",
  );
export const contractExpectationSchema = z.object({
  method: z.enum(HTTP_METHODS),
  path: ruleSchema.shape.path,
  goal: z.string().trim().min(1).max(500),
  expected: z.string().trim().min(1).max(2000),
  response: z
    .object({
      status: z.string().regex(/^[1-5]\d\d$|^[1-5]XX$|^default$/),
      location: z.string().trim().min(1).max(1000),
      documentedStatuses: z
        .array(z.string().regex(/^[1-5]\d\d$|^[1-5]XX$|^default$/))
        .min(1)
        .max(1000),
      schemaVersion: z.enum(["3.0", "3.1"]),
      schemaDialect: z.string().trim().max(200).optional(),
      content: z
        .array(
          z.object({
            mediaType: z.string().trim().min(1).max(200),
            location: z.string().trim().min(1).max(1000),
            schema: z.unknown().optional(),
          }),
        )
        .max(20),
    })
    .optional(),
  source: z.object({
    kind: z.enum(["openapi", "workflow"]),
    name: short,
    location: z.string().trim().min(1).max(1000),
    excerpt: z.string().trim().min(1).max(4000),
  }),
});
export type ContractExpectation = z.infer<typeof contractExpectationSchema>;
export const paymentMethodSchema = z.enum(["prepaid", "customer_key"]);
export type PaymentMethod = z.infer<typeof paymentMethodSchema>;
export const runStartSchema = z
  .object({
    fixPreference: z.enum(fixChoices).optional(),
    paymentMethod: paymentMethodSchema.optional(),
    providerKeyId: providerKeyIdSchema.optional(),
    providerKeyRevision: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe(
        "Expected billing key revision from preflight. A changed key rejects admission.",
      ),
  })
  .strict()
  .refine(
    (v) => v.providerKeyRevision === undefined || !!v.providerKeyId,
    "A key revision requires its key alias.",
  );

// Git's own rules for a branch name (git check-ref-format). GitHub allows 255
// characters. A name may hold quotes, $ and line separators, so never put one
// in a command, and encode it in an address.
export const branchName = z
  .string()
  .max(255)
  .regex(
    /^(?![/.-]|@$)(?![^]*(?:\.\.|\/[/.]|@\{|\.lock(?:\/|$)))[^\0-\x20\x7f~^:?*[\\]+(?<![/.])$/,
    "Use a branch name, such as main.",
  );
const agentFields = {
  automationId: z
    .uuid()
    .optional()
    .describe(
      "Optional workspace service identity for schedules and deployment starts. Defaults to the workspace scheduled automation identity.",
    ),
  verificationMaxMinutes: z
    .number()
    .int()
    .min(1)
    .max(MAX_RUN_MINUTES)
    .optional(),
  providerKeyId: providerKeyIdSchema
    .nullable()
    .optional()
    .describe(
      "Saved billing key alias for this model provider. Omit or use null to follow the provider default.",
    ),
  schedulePaymentMethod: paymentMethodSchema
    .optional()
    .describe(
      "What pays for scheduled runs: customer_key (your provider key, the default) or prepaid (Lux credits, Claude models in the hosted sandbox only). With prepaid, Lux holds maxCostCents before each run and skips a run that the balance can't cover. Runs you start choose their own paymentMethod.",
    ),
  inputFiles: z
    .array(z.string().uuid())
    .max(4)
    .refine((ids) => new Set(ids).size === ids.length, "Select each file once.")
    .optional(),
  apiCredentials: z
    .array(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9 _-]{0,79}$/))
    .max(10)
    .refine(
      (values) => new Set(values).size === values.length,
      "Select each API token once.",
    )
    .optional(),
  execution: z
    .enum(EXECUTION_IDS)
    .optional()
    .describe(
      "Execution for new runs: openai_hosted (default) or local_worker. Local workers require a local Lux instance with Podman; unavailable execution never falls back to hosted compute.",
    ),
  connectorId: z
    .uuid()
    .nullable()
    .optional()
    .describe(
      "Private connector ID for local_worker execution. Omit for a local Lux worker.",
    ),
  model: modelInput
    .optional()
    .describe(
      "Model for new runs. A new agent that omits it uses the account default model from PUT /account/launch-defaults, or a model that your saved key or Lux credits can pay for. Existing runs keep their saved model and prices.",
    ),
  name: short.default(DEFAULT_AGENT_NAME),
  task: z
    .string()
    .trim()
    .min(1)
    .max(MAX_AGENT_BRIEF_LENGTH)
    .default(DEFAULT_TEST.task),
  systemPrompt: z.string().trim().max(12000).optional(),
  role: short.default("Customer"),
  branch: branchName
    .nullable()
    .optional()
    .describe(
      "For a repository project: the branch to read. Omit or use null for the repository's default branch. Each run reads the newest commit when it starts.",
    ),
  expectations: z.array(contractExpectationSchema).max(100).default([]),
  additionalOrigins: z
    .array(originUrl)
    .max(10)
    .refine(
      (origins) => new Set(origins).size === origins.length,
      "Use each approved origin once.",
    )
    .optional()
    .describe(
      "Additional app, API, or login origins approved for this agent. These origins can receive target credentials. Path and method rules apply to each origin.",
    ),
  rules: z
    .array(ruleSchema)
    .max(100)
    .transform((rules) => (rules.length ? rules : defaultScope()))
    .prefault([])
    .describe(
      "Optional. Omit or send an empty array to allow all paths and HTTP methods on the project origin and additionalOrigins. Custom rules replace this default. Cleanup registration and strict browser request scope are optional.",
    ),
  strictBrowserScope: z
    .boolean()
    .default(false)
    .describe(
      "Apply test path rules to page dependencies too. By default, public page dependencies can load.",
    ),
  requireCleanup: z
    .boolean()
    .default(false)
    .describe(
      "Require cleanup registration before resource writes. Optional; the agent must still avoid unrelated or destructive changes.",
    ),
  mcpTools: z
    .array(z.string().regex(/^[A-Za-z0-9_-]+\/[A-Za-z0-9_.-]+$/))
    .max(50)
    .default([]),
  software: softwarePlanSchema.optional(),
  mode: z
    .enum(["first", "coverage", "vanilla"])
    .default("coverage")
    .describe(
      "Legacy execution compatibility. Use maxFindings to set the finding limit and execution to choose where the agent runs.",
    ),
  maxFindings: z
    .number()
    .int()
    .min(1)
    .max(50)
    .default(DEFAULT_TEST.maxFindings),
  maxActions: z
    .number()
    .int()
    .optional()
    .describe("No longer used. Runs stop at their cost and time limits."),
  maxMinutes: z
    .number()
    .int()
    .min(1)
    .max(MAX_RUN_MINUTES)
    .default(DEFAULT_TEST.maxMinutes),
  maxCostCents: z
    .number()
    .int()
    .min(1)
    .max(100000)
    .default(DEFAULT_TEST.maxCostCents)
    .describe(
      "Projected usage limit in cents. A configured stop threshold, not a cost forecast or guaranteed cap; delayed usage may exceed it.",
    ),
  scheduleWindow: scheduleWindowSchema.prefault({}),
  intervalMinutes: z.number().int().min(0).max(10080).default(0),
  cronExpression: z.string().trim().max(100).optional(),
  scheduleTimeZone: z.string().trim().max(100).default("UTC"),
  scheduleStartAt: z.string().datetime({ offset: true }).optional(),
  scheduleEndAt: z.string().datetime({ offset: true }).optional(),
  maxScheduledRuns: z.number().int().min(1).max(1000).optional(),
  maxScheduledMinutes: z.number().int().min(1).max(250000).optional(),
  maxScheduledCostCents: z.number().int().min(1).max(10000000).optional(),
  stopOnFinding: z.boolean().default(false),
  notificationEvents: z
    .array(
      z.enum([
        ...bugAlertEvents,
        "run.failed",
        "schedule.completed",
        "run.thread",
      ]),
    )
    .max(5)
    .default([...bugAlertEvents]),
};
const hasTestSurface = (agent: {
  mode: "first" | "coverage" | "vanilla";
  rules: { purpose: "test" | "support" }[];
  mcpTools: string[];
  software?: unknown;
}) =>
  agent.mode === "vanilla" ||
  agent.rules.some((rule) => rule.purpose === "test") ||
  agent.mcpTools.length > 0 ||
  Boolean(agent.software);
export const agentSchema = z
  .object({ projectId: short, ...agentFields })
  .refine(hasTestSurface, "Add a test path or MCP tool.")
  .superRefine((agent, ctx) => {
    validateExpectations(agent, ctx);
    validateAgentBrief(agent, ctx);
    const loginError = loginScopeError(agent);
    if (loginError)
      ctx.addIssue({ code: "custom", path: ["rules"], message: loginError });
    try {
      validateSchedule(agent);
    } catch (error) {
      ctx.addIssue({ code: "custom", message: (error as Error).message });
    }
  });
// Creation defaults must never overwrite fields omitted from a partial update.
type AgentFields = typeof agentSchema.shape;
const patchFields = Object.fromEntries(
  Object.entries(agentSchema.shape).map(([key, field]) => [
    key,
    (field instanceof z.ZodDefault || field instanceof z.ZodPrefault
      ? field.unwrap()
      : field
    ).optional(),
  ]),
  // SAFETY: Zod shape rebuilt via Object.entries loses key-level types; mapped type restores them
) as unknown as { [Key in keyof AgentFields]: z.ZodOptional<AgentFields[Key]> };
export const agentPatchSchema = z.object(patchFields).strict();
export const agentCopySchema = agentPatchSchema.extend({
  start: z.boolean().optional(),
});
export const agentDraftSchema = z
  .object(agentFields)
  .refine(hasTestSurface, "Add a test path or MCP tool.")
  .superRefine((agent, ctx) => {
    validateExpectations(agent, ctx);
    validateAgentBrief(agent, ctx);
    const loginError = loginScopeError(agent);
    if (loginError)
      ctx.addIssue({ code: "custom", path: ["rules"], message: loginError });
    try {
      validateSchedule(agent);
    } catch (error) {
      ctx.addIssue({ code: "custom", message: (error as Error).message });
    }
  });
function validateAgentBrief(
  agent: { task: string; systemPrompt?: string },
  ctx: z.RefinementCtx,
) {
  if (agentBrief(agent).length > MAX_AGENT_BRIEF_LENGTH)
    ctx.addIssue({
      code: "custom",
      path: ["task"],
      message: "Keep the complete test brief within 24,002 characters.",
    });
}
function validateExpectations(
  agent: {
    expectations: ContractExpectation[];
    rules: z.infer<typeof ruleSchema>[];
  },
  ctx: z.RefinementCtx,
) {
  if (JSON.stringify(agent.expectations).length > 60_000)
    ctx.addIssue({
      code: "custom",
      path: ["expectations"],
      message: "Contract goals must fit within 60 KB. Select fewer goals.",
    });
  agent.expectations.forEach((item, index) => {
    if (
      !agent.rules.some(
        (rule) =>
          rule.purpose === "test" &&
          rule.methods.includes(item.method) &&
          (rule.path === item.path ||
            (rule.path.endsWith("/*") &&
              item.path.startsWith(rule.path.slice(0, -1)))),
      )
    )
      ctx.addIssue({
        code: "custom",
        path: ["expectations", index],
        message: "Contract goal must be within the test scope.",
      });
  });
}
export const setupSchema = z
  .object({
    project: projectSchema,
    agent: agentDraftSchema.strict().prefault({}),
    start: z.boolean().optional(),
    reuseProject: z.boolean().optional(),
  })
  .strict();
export const PRIVATE_MODEL_MESSAGE =
  "Gemini models can't read private repositories yet. Choose a Claude or GPT model.";
export function validateAgentProject(
  agent: Pick<AgentInput, "mcpTools"> &
    Partial<
      Pick<
        AgentInput,
        | "branch"
        | "model"
        | "execution"
        | "additionalOrigins"
        | "apiCredentials"
        | "inputFiles"
        | "software"
        | "expectations"
      >
    >,
  project: Pick<ProjectInput, "mcps" | "origin"> &
    Partial<Pick<Project, "privateRepository">>,
) {
  if (projectRepository(project)) {
    ensure(
      !project.privateRepository ||
        !agent.model ||
        modelProvider(agent.model) !== "google",
      PRIVATE_MODEL_MESSAGE,
      409,
    );
    ensure(
      agent.execution !== "local_worker",
      "Agents read a repository in the hosted sandbox. Choose hosted execution.",
    );
    ensure(
      !agent.mcpTools.length &&
        !agent.additionalOrigins?.length &&
        !agent.apiCredentials?.length &&
        !agent.inputFiles?.length &&
        !agent.software &&
        !agent.expectations?.length,
      "An agent that reads a repository can't use MCP tools, API tokens, input files, software, contract goals or additional origins.",
    );
  } else
    ensure(
      !agent.branch,
      "Only an agent that reads a repository has a branch.",
    );
  ensure(
    agent.mcpTools.every((selected) =>
      project.mcps.some((connection) =>
        connection.tools.some(
          (tool) => `${connection.name}/${tool}` === selected,
        ),
      ),
    ),
    "Select only MCP tools configured for this project.",
  );
}
// A value that fits none of several shapes is reported only as "Invalid input".
// Use the problems of the shape it came closest to, so the field is named.
export function specificIssues(error: {
  issues: z.core.$ZodIssue[];
}): z.core.$ZodIssue[] {
  return error.issues.flatMap((issue) => {
    if (issue.code !== "invalid_union" || !issue.errors.length) return [issue];
    const shapes = issue.errors.map((issues) => specificIssues({ issues }));
    // A value of another type altogether is further away than one bad field.
    const distance = (issues: z.core.$ZodIssue[]) =>
      issues.length +
      (issues.some((item) => !item.path.length && item.code === "invalid_type")
        ? 1000
        : 0);
    const closest = shapes.reduce((best, shape) =>
      distance(shape) < distance(best) ? shape : best,
    );
    return closest.map((item) => ({
      ...item,
      path: [...issue.path, ...item.path],
    }));
  });
}
export function validationError(error: z.ZodError): string {
  return specificIssues(error)
    .map((issue) =>
      issue.path.length
        ? `${issue.path.join(".")}: ${issue.message}`
        : issue.message,
    )
    .join("; ");
}
export type ProjectInput = z.infer<typeof projectSchema>;
export type AgentInput = z.infer<typeof agentSchema>;
export interface RecordBase {
  id: string;
  createdAt: string;
  updatedAt?: string;
}
export type Project = ProjectInput &
  RecordBase & {
    findingRevision?: number;
    verificationSettings?: VerificationSettings;
    verificationEnabledAt?: string;
    verificationReservedCents?: number;
    repairSettings?: RepairSettings;
    repairEnabledAt?: string;
    // Set when the repository is private. lost says why Lux can't read it now.
    privateRepository?: { lost?: string };
  };
export type Agent = AgentInput &
  RecordBase & {
    archivedAt?: string;
    listOrder?: number;
    nativeRegression?: NativeCheck & { origin: string };
    regression?: NonNullable<Run["fixCheck"]> & { origin: string };
    nextRunAt?: number;
    // The original due time, and which retry (if any) is waiting for a branch.
    scheduleWaitingSince?: number;
    scheduleBranchRetryAt?: number;
    scheduleDisabledReason?: string;
    lastRunAt?: number;
    // Manual runs do not change when scheduled runs happen.
    lastScheduledRunAt?: number;
    scheduledMonth?: string;
    scheduledRuns?: number;
    scheduledRunsTotal?: number;
    scheduledReservedMinutes?: number;
    scheduledCostCapacityCents?: number;
    skippedScheduledRuns?: number;
    lastScheduleSkipReason?: string;
    queuedStart?: QueuedStart;
    queuedStartError?: string;
  };
// A manual start saved while another agent's run overlaps this scope.
export interface QueuedStart {
  fixPreference?: FixChoice;
  requestedAt: string;
  source?: "web" | "api" | "slack" | "discord" | "deployment";
  paymentMethod?: PaymentMethod;
  providerKeyId?: string;
  providerKeyRevision?: number;
  id?: string;
  reason?: AdmissionReason;
  waitingForRunId?: string;
  waitingForAgentName?: string;
}
export interface UsageLedger {
  month: string;
  reservedCents: number;
  usedCents: number;
  monthlyCents: number;
  remainingCents: number;
  activeWorkers: number;
  activeRuns: number;
  concurrentRuns: number;
}
export interface Snapshot {
  agent: Agent;
  project: Project;
}
export type RunState =
  | "queued"
  | "running"
  | "verifying"
  | "pausing"
  | "paused"
  | "stopping"
  | "cleaning"
  | "completed"
  | "stopped"
  | "blocked"
  | "failed";
export const ACTIVE: RunState[] = [
  "queued",
  "running",
  "verifying",
  "pausing",
  "paused",
  "stopping",
  "cleaning",
  "blocked",
];
export interface PullRequestCheck {
  repository: string;
  number: number;
  title: string;
  url: string;
  sha: string;
}
export interface PreviewReport {
  tested: { flow: string; result: "works" | "bug" }[];
  notTested: { flow: string; reason: string }[];
  earlierFindings: {
    id: string;
    status: "fixed" | "still_failing" | "not_checked";
    evidenceId: string | null;
  }[];
}
// A repair and a preview run both execute code nobody has merged or reviewed. A
// repository run reads text that anyone may have written, which can try to
// steer the agent. None of them receives a secret.
export const runsUntrustedCode = (
  run: Pick<Run, "repair" | "pullRequest" | "snapshot">,
) =>
  !!(run.repair || run.pullRequest || projectRepository(run.snapshot.project));
export interface Run extends RecordBase {
  fixPreference?: FixChoice;
  budgetCents?: number;
  budgetPause?: { at: string; maxCostCents: number; expiresAt: string };
  budgetResume?: { requestId: string; requestedAt: string };
  // Lux asked the agent to stop testing and report before a limit. The rules
  // are beside requestReport in vanilla.ts.
  reportRequest?: {
    state: "requested" | "sent" | "failed";
    limit: "spending" | "time";
    at: string;
  };
  // Lux sent a bug hunt back to what it had not tested. turnId is the turn that
  // stopped early. The rules are beside keepTesting in vanilla.ts.
  keepTesting?: {
    state: "requested" | "sent" | "refused";
    turnId: string;
    times: number;
    at: string;
  };
  providerKeyId?: string;
  providerKeyRevision?: number;
  providerKeyName?: string;
  execution?: "openai_hosted" | "local_worker";
  nativeCheck?: NativeCheck;
  nativeArtifactsSaved?: string;
  nativeCleanupAttempts?: number;
  nativeLastReconciledAt?: string;
  nativeReconciliationFailures?: number;
  stoppingAt?: string;
  // Lux ended this run without confirming that its provider session is gone.
  cleanupUnconfirmedAt?: string;
  nativeBrowserStartedAt?: string;
  nativeBrowserReadyAt?: string;
  repair?: RepairPlan;
  // Verified at request time, separate from the plan sent to the model.
  repairRequesterId?: number;
  repairResult?: RepairResult;
  mergeVerification?: "started" | "waiting_for_deploy" | "unavailable";
  repairPublishing?: boolean;
  // The commit Lux made for this fix, saved before any branch points at it.
  repairCommit?: string;
  // When Lux may next check a stuck fix in the background, in epoch ms.
  repairSettleAfter?: number;
  repairFeedbackAttemptedId?: number;
  repairFeedbackCheckedAt?: number;
  agentId: string;
  source?: "web" | "api" | "slack" | "discord" | "schedule" | "deployment";
  scheduled?: boolean;
  deployment?: {
    repository: string;
    deploymentId: number;
    environment: string;
    url: string;
  };
  // Set when the target is a pull request's preview. Unmerged code receives no
  // saved logins, tokens, files, or connections.
  pullRequest?: PullRequestCheck;
  previewReport?: PreviewReport;
  // The code a repository run reads. Fixed when the run starts, so its report
  // can be checked against the same commit.
  investigation?: {
    repository: string;
    branch: string;
    commit: string;
    private?: true;
  };
  fixCheck?: {
    findingId: string;
    sourceRunId: string;
    assertion: Assertion;
    sourceContext: string;
    target: { kind: string; url: string; method?: string };
    steps: {
      kind: "http" | "browser" | "mcp" | "computer";
      action: Record<string, unknown>;
    }[];
  };
  fixIndex?: number;
  fixInFlight?: boolean;
  fixContext?: string;
  fixEvidenceId?: string;
  fixResult?: {
    status: "fixed" | "still_failing";
    evidenceId: string;
    observedAt?: string;
    comparison?: AssertionComparison;
  };
  blockers?: string[];
  vanillaResult?: string;
  // What a bug hunt says it tested, so the next run of it can go elsewhere.
  coverage?: { tested: string[]; notTested: string[] };
  // Absent on sessions started before evidence-based report targets.
  agentReportVersion?: 2;
  vanillaStartedAt?: string;
  vanillaCheckedAt?: number;
  model?: string;
  billing?: {
    mode: PaymentMethod;
    modelPayer: "customer" | "lux";
    markupPercent: number;
    budgetIncludesMarkup?: boolean;
    // Version 2 uses saved Responses sessions; version 3 uses managed agents.
    usageVersion?: 2 | 3;
    modelPrice: {
      version: string;
      inputMicrosPerMillion: number;
      cachedInputMicrosPerMillion: number;
      outputMicrosPerMillion: number;
    };
  };
  prepaidBudgetCents?: number;
  prompts?: { explore: string; verify: string };
  snapshot: Snapshot;
  startedBy?: string;
  state: RunState;
  completedAt?: string;
  phase: "explore" | "verify";
  sessionId?: string;
  ignoredTurnId?: string;
  sessionRecoveryAttempted?: boolean;
  traceError?: string;
  idleContinuation?: { actions: number; attempts: number };
  continuation?: {
    number: number;
    createdAt: string;
    minutes: number;
    maxCostCents?: number;
  };
  explorerSessionId?: string;
  verifierSessionIds: string[];
  candidateId?: string;
  findingReview?: {
    revision: number;
    ids: string[];
    completeIds: string[];
    candidateId?: string;
  };
  actions: number;
  deadline: number;
  remainingMs?: number;
  // The last time a hosted run made progress, and the progress counters then.
  progressAt?: string;
  progressMark?: string;
  stopReason?: string;
  error?: string;
  cleanPasses?: number;
  discoveryVersion?: number;
  completionRequested?: boolean;
  // Vault preparation can restart after Pause within the same session attempt.
  apiVault?: {
    operationId: string;
    state: "creating" | "ready" | "deleted";
    id?: string;
  };
  sessionCreating?: boolean;
  remoteClosed?: boolean;
  toolCalls?: number;
  passEvidenceAt?: string;
  sessionAttempt?: string;
  uncertainWrite?: boolean;
}
export function canSendRunInput(
  run: Pick<Run, "state" | "deadline" | "remainingMs">,
  now = Date.now(),
) {
  const remaining = ["paused", "blocked"].includes(run.state)
    ? (run.remainingMs ?? run.deadline - now)
    : run.deadline - now;
  return (
    ["running", "verifying", "paused", "blocked"].includes(run.state) &&
    remaining > 0
  );
}

// Position on a screenshot, as fractions of its width and height.
export type PictureMark = { x: number; y: number; w: number; h: number };
export interface Observation {
  file?: { name: string; size: number; sha256: string; data?: string };
  recording?: { mediaType: "video/mp4" | "video/webm"; data: string };
  screenshot?: { mediaType: "image/jpeg" | "image/png"; data: string };
  hasScreenshot?: boolean;
  screenshotBytes?: number;
  // What a screenshot shows, and the part it is about.
  caption?: string;
  mark?: PictureMark;
  targetLabel?: string;
  status?: number;
  body?: string;
  url?: string;
  blocked?: string[];
  stopped?: string[];
  contractChecks?: ResponseContractCheck[];
  [key: string]: unknown;
}
export interface ResponseContractCheck {
  result: "passed" | "mismatch" | "partial";
  source: { name: string; location: string };
  issues: {
    kind: "status" | "content_type" | "schema" | "not_checked";
    message: string;
    location: string;
  }[];
}
export interface Evidence extends RecordBase {
  attachmentsOmitted?: ("screenshot" | "recording" | "file")[];
  runId: string;
  phase: "explore" | "verify" | "cleanup";
  kind: string;
  action: Record<string, unknown>;
  observation: Observation;
  contextId: string;
  trace?: TraceStep;
}
export const traceStepSchema = z
  .object({
    source: z.string().min(1).max(600),
    traceId: z.string().regex(/^[a-f0-9]{32}$/),
    spanId: z.string().regex(/^[a-f0-9]{16}$/),
    parentId: z
      .string()
      .regex(/^[a-f0-9]{16}$/)
      .optional(),
    type: z.enum([
      "session",
      "turn",
      "message",
      "reasoning",
      "tool",
      "evidence",
      "error",
    ]),
    name: z.string().max(200),
    status: z.string().max(40),
    sessionId: z.string().max(200).optional(),
    turnId: z.string().max(200).optional(),
    itemId: z.string().max(200).optional(),
    callId: z.string().max(200).optional(),
    attemptId: z.string().uuid().optional(),
    diagnostics: z
      .object({
        input: z.enum(["provided", "unavailable"]),
        output: z.enum(["provided", "unavailable"]),
        error: z.enum(["provided", "unavailable"]),
      })
      .strict()
      .optional(),
    startedAt: z.number().int().nonnegative().optional(),
    endedAt: z.number().int().nonnegative().optional(),
    timing: z.enum(["measured", "provider", "observed"]),
    preview: z.string().max(500).optional(),
    parts: z.array(z.string().uuid()).max(63).optional(),
    fragmentOf: z
      .string()
      .regex(/^[a-f0-9]{16}$/)
      .optional(),
    payloadHash: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
  })
  .strict();
export type TraceStep = z.infer<typeof traceStepSchema>;
// Image bytes stay in private storage, not in model text prompts.
export function evidenceText(e: Evidence): Evidence {
  const { screenshot, recording, file, ...observation } = e.observation;
  return {
    ...e,
    observation: {
      ...observation,
      ...(file
        ? { file: { name: file.name, size: file.size, sha256: file.sha256 } }
        : {}),
      ...(screenshot ? { hasScreenshot: true } : {}),
      ...(recording ? { hasRecording: true } : {}),
    },
  };
}
// Screenshots and generated files have their own endpoints. File bytes must
// not be sent by evidence detail, which does not require export permission.
export function evidenceDetail(e: Evidence): Evidence {
  const { screenshot, file, ...observation } = e.observation;
  if (!screenshot && !file) return e;
  return {
    ...e,
    observation: {
      ...observation,
      ...(screenshot
        ? { hasScreenshot: true, screenshotBytes: base64Bytes(screenshot.data) }
        : {}),
      ...(file
        ? { file: { name: file.name, size: file.size, sha256: file.sha256 } }
        : {}),
    },
  };
}
// Keep list responses small. Full saved inputs and results load on demand.
export function evidenceSummary(
  // A stored row also holds the location of its full copy. Nobody reads it here.
  { blob: _blob, ...e }: Evidence & { blob?: unknown },
): Evidence {
  return {
    ...e,
    action: {
      method: e.action.method,
      action: e.action.action,
      ...(e.action.program ? { program: e.action.program } : {}),
      ...(["agent_artifact", "generated_file"].includes(e.kind) &&
      typeof e.action.path === "string"
        ? { path: e.action.path }
        : {}),
    },
    observation: {
      ...(e.observation.file
        ? {
            file: {
              name: e.observation.file.name,
              size: e.observation.file.size,
              sha256: e.observation.file.sha256,
            },
          }
        : {}),
      ...(["agent_artifact", "generated_file"].includes(e.kind) &&
      typeof e.observation.artifactId === "string"
        ? { artifactId: e.observation.artifactId }
        : {}),
      // Lux reads these to save each check of a fix once, however often it retries.
      ...(e.kind === "repair_check"
        ? {
            nativeRepairArtifactId: e.observation.nativeRepairArtifactId,
            nativeRepairCheckIndex: e.observation.nativeRepairCheckIndex,
          }
        : {}),
      ...(e.observation.recording || e.observation.hasRecording
        ? { hasRecording: true }
        : {}),
      url: e.observation.url,
      status: e.observation.status,
      ...(e.observation.targetLabel
        ? { targetLabel: e.observation.targetLabel }
        : {}),
      ...(e.observation.contractChecks
        ? {
            contractChecks: e.observation.contractChecks.map((check) => ({
              ...check,
              issues: [],
            })),
          }
        : {}),
      ...(e.observation.exitCode !== undefined
        ? { exitCode: e.observation.exitCode }
        : {}),
      ...(e.observation.screenshot || e.observation.hasScreenshot
        ? {
            hasScreenshot: true,
            screenshotBytes: e.observation.screenshot
              ? base64Bytes(e.observation.screenshot.data)
              : (e.observation.screenshotBytes ?? LEGACY_SCREENSHOT_BYTES),
            ...(e.observation.caption
              ? { caption: e.observation.caption }
              : {}),
            ...(e.observation.mark ? { mark: e.observation.mark } : {}),
          }
        : {}),
    },
  };
}
// Page observations must remain available when a page makes many background requests.
export function recentTestEvidence(
  evidence: readonly Evidence[],
  actions = 30,
  network = 10,
): Evidence[] {
  const direct = evidence.filter(
    (e) => e.kind !== "trace" && e.kind !== "browser_network",
  );
  const background = evidence.filter((e) => e.kind === "browser_network");
  return [
    ...(actions > 0 ? direct.slice(-actions) : []),
    ...(network > 0 ? background.slice(-network) : []),
  ].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}
export const assertionSchema = z.object({
  field: z.enum(["status", "body", "url", "clipboard"]),
  operator: z.enum(["equals", "contains", "not_contains"]),
  value: z.union([z.string().min(1).max(2000), z.number()]),
});
export type Assertion = z.infer<typeof assertionSchema>;
export const assertionComparisonSchema = z
  .object({
    field: assertionSchema.shape.field,
    operator: assertionSchema.shape.operator,
    expected: z.string().max(12000),
    actual: z.string().max(2000),
    actualTruncated: z.boolean(),
    passed: z.boolean(),
  })
  .strict();
export type AssertionComparison = z.infer<typeof assertionComparisonSchema>;
// Lines Lux read from the repository at the investigated commit.
export interface CodeExcerpt {
  path: string;
  startLine: number;
  endLine: number;
  // Missing for a private repository: its lines are kept apart. See
  // private-repositories.ts.
  text?: string;
  // The same lines on GitHub, at that commit.
  url: string;
}
export interface Finding extends RecordBase {
  // The short code people see, such as NOR-12. The hosted database assigns it
  // and it never changes; a finding saved on this computer has none.
  code?: string;
  snoozedUntil?: string;
  readBy?: Record<string, string>;
  verificationAutoAttemptedAt?: string;
  verificationRunId?: string;
  // What the automatic second check found. Derived from its run, never stored.
  secondCheck?: { runId: string; result: "reproduced" | "not_reproduced" };
  repairAutoAttemptedAt?: string;
  reportAttachments?: AttachmentSelection;
  runId: string;
  projectId: string;
  // The pull request whose preview has this bug. It may not be in production.
  pullRequest?: Pick<PullRequestCheck, "repository" | "number" | "url">;
  // Screenshots of the steps to this preview bug, in order.
  stepEvidenceIds?: string[];
  title: string;
  severity: "low" | "medium" | "high" | "critical";
  surface: string;
  expected: string;
  basis: string;
  actual: string;
  steps: string;
  impact?: string;
  suggestedFix?: string;
  // Set on a bug found by reading a repository.
  rootCause?: string;
  sourceCode?: CodeExcerpt[];
  evidenceIds: string[];
  assertion?: Assertion;
  status:
    | "suspected"
    | "candidate"
    | "confirmed"
    | "rejected"
    | "unresolved"
    | "duplicate";
  fingerprint: string;
  method?: string;
  verification?: string;
  duplicateOf?: string;
  duplicateReason?: string;
  verifiedAt?: string;
  observedAt?: string;
  regressionOf?: string;
  comparisonRetries?: number;
  occurrenceCount?: number;
  lastObservedAt?: string;
  fixedAt?: string;
  latestOccurrenceId?: string;
  resolution?: "open" | "fixed" | "still_failing";
  fixRunId?: string;
  priority?: "urgent" | "high" | "normal" | "low";
  queueState?: string;
  assigneeId?: string;
  // Team labels, unique without regard to case. See finding-tags.ts.
  tags?: string[];
  // Set when a person marks the finding fixed. See fix-request.ts.
  fixRequest?: FixRequest;
  closeReason?: string;
  // A team member's free-text context. Shown to people, not to agents.
  note?: string;
  // Set when the team closes the finding as intended behavior. Agents read it
  // through known findings and stop reporting matching behavior.
  notABugReason?: string;
}
export interface FixRequest {
  requestedAt: string;
  requestedBy: string;
  // The one automatic check a deploy may start for this request.
  autoCheckedAt?: string;
  mergedRevision?: string;
  mergedRepository?: string;
  mergedRepositoryId?: number;
  mergedAt?: string;
  mergeCommit?: string;
  checkUnavailable?: boolean;
  deploymentId?: string;
  settledAt?: string;
  outcome?: "passed" | "still_broken" | "check_failed";
  runId?: string;
}
export interface Coverage extends RecordBase {
  runId: string;
  key: string;
  description: string;
  status: "planned" | "passed" | "bug" | "blocked";
  evidenceIds: string[];
}
export interface Resource extends RecordBase {
  cleanupAcknowledgement?: {
    operator: string;
    at: string;
    confirmation: string;
  };
  runId: string;
  label: string;
  method: "DELETE" | "POST";
  url: string;
  body?: string;
  verifyUrl: string;
  absentStatus: number;
  identity: string;
  contextId: string;
  phase: "explore" | "verify";
  candidateId?: string;
  state: "pending" | "complete" | "failed";
  error?: string;
}
export const activityDetailsSchema = z
  .object({
    tool: z.enum([
      "inspect_run",
      "known_findings",
      "coverage",
      "http_request",
      "browser",
      "mcp",
      "computer",
      "register_cleanup",
      "candidate",
      "report_finding",
      "verdict",
      "finish",
      "report_blocker",
      "unknown",
    ]),
    phase: z.enum(["explore", "verify", "cleanup"]),
    outcome: z.enum(["recorded", "failed"]),
    description: z.string().max(12000).optional(),
    coverageStatus: z.enum(["planned", "passed", "bug", "blocked"]).optional(),
    evidenceIds: z.array(z.string().uuid()).max(40),
  })
  .strict();
export interface Activity extends RecordBase {
  runId: string;
  message: string;
  details?: z.infer<typeof activityDetailsSchema>;
}
export interface Records {
  project: Project;
  agent: Agent;
  run: Run;
  evidence: Evidence;
  finding: Finding;
  coverage: Coverage;
  resource: Resource;
  event: Activity;
}

export function matches(path: string, rule: string): boolean {
  if (rule.endsWith("*")) return path.startsWith(rule.slice(0, -1));
  const actual = path.split("/");
  const pattern = rule.split("/");
  return (
    actual.length === pattern.length &&
    pattern.every((part, index) =>
      /^\{[A-Za-z_][A-Za-z0-9_]*\}$/.test(part)
        ? Boolean(actual[index])
        : actual[index] === part,
    )
  );
}
export function inScope(
  url: string,
  method: string,
  snapshot: Snapshot,
  testOnly = false,
): boolean {
  const u = new URL(url, snapshot.project.origin);
  return (
    targetOrigins(snapshot).includes(u.origin) &&
    !u.username &&
    !u.password &&
    snapshot.agent.rules.some(
      (r) =>
        (!testOnly || r.purpose === "test") &&
        r.methods.includes(method as (typeof r.methods)[number]) &&
        matches(u.pathname, r.path) &&
        // An encoded slash or dot can disguise a path, so it could leave the
        // paths a rule allows. A rule for the whole site has none to leave, but
        // writes stay refused: other checks also read their path.
        (!/%2f|%5c|%2e/i.test(u.pathname) ||
          (r.path === "/*" && ["GET", "HEAD", "OPTIONS"].includes(method))),
    )
  );
}
export function targetOrigins(snapshot: Snapshot): string[] {
  return [snapshot.project.origin, ...(snapshot.agent.additionalOrigins ?? [])];
}
export function sameEndpoint(
  left: string,
  right: string,
  origin: string,
): boolean {
  const a = new URL(left, origin),
    b = new URL(right, origin);
  return a.origin === b.origin && a.pathname === b.pathname;
}
type Scope = Snapshot & Pick<Run, "investigation"> & { oneBug?: boolean };
export function runScope(run: Run): Scope {
  return {
    ...run.snapshot,
    investigation: run.investigation,
    oneBug: Boolean(run.nativeCheck || run.fixCheck || run.repair),
  };
}
export function scopeOverlap(a: Scope, b: Scope): boolean {
  const left = projectRepository(a.project);
  const right = projectRepository(b.project);
  if (left && right) {
    if (
      left.toLowerCase() !== right.toLowerCase() ||
      a.project.privateRepository ||
      b.project.privateRepository
    )
      return false;
    // Checking a known bug doesn't repeat an investigation.
    if (
      [a, b].some(
        ({ oneBug, agent }) =>
          oneBug || agent.nativeRegression || agent.regression,
      )
    )
      return false;
    // Only a known, different branch rules out a collision. Git may return
    // HEAD without a symbolic target, or the worker may not have read it yet.
    const branch = ({ agent, investigation }: Scope) =>
      agent.branch ||
      (investigation?.branch === "HEAD" ? undefined : investigation?.branch);
    return !branch(a) || !branch(b) || branch(a) === branch(b);
  }
  return (
    targetOrigins(a).some((origin) => targetOrigins(b).includes(origin)) &&
    overlap(a.agent, { ...b.agent, projectId: a.agent.projectId })
  );
}
export function overlap(a: AgentInput, b: AgentInput): boolean {
  return (
    a.projectId === b.projectId &&
    a.role.toLowerCase() === b.role.toLowerCase() &&
    (a.mcpTools.some((t) => b.mcpTools.includes(t)) ||
      Boolean(
        a.software?.commands.some((command) =>
          b.software?.commands.some(
            (other) =>
              command.program === other.program &&
              command.prefix.join("\u0000") === other.prefix.join("\u0000"),
          ),
        ),
      ) ||
      a.rules.some((x) =>
        b.rules.some(
          (y) =>
            x.purpose === "test" &&
            y.purpose === "test" &&
            x.methods.some(
              (m) =>
                !["GET", "HEAD", "OPTIONS"].includes(m) &&
                y.methods.includes(m),
            ) &&
            (matches(x.path.replace(/\*$/, ""), y.path) ||
              matches(y.path.replace(/\*$/, ""), x.path)),
        ),
      ))
  );
}
export function fingerprint(
  finding: Pick<Finding, "surface" | "assertion" | "expected" | "method">,
  projectId: string,
  role: string,
): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        projectId,
        role.toLowerCase(),
        finding.surface,
        finding.method,
        finding.assertion?.field,
        finding.assertion?.operator,
        finding.assertion?.value ?? finding.expected,
      ]),
    )
    .digest("hex");
}
export function canAssert(evidence: Evidence, assertion: Assertion): boolean {
  const observed = evidence.observation[assertion.field];
  return (
    observed !== undefined &&
    !evidence.observation.blocked?.length &&
    (assertion.field !== "body" || !evidence.observation.bodyTruncated) &&
    (!["body", "clipboard"].includes(assertion.field) ||
      !String(observed).includes("[redacted]") ||
      (assertion.operator === "not_contains" &&
        !String(assertion.value).includes("[redacted]") &&
        String(observed).includes(String(assertion.value))))
  );
}
export function canPropose(evidence: Evidence, assertion: Assertion): boolean {
  if (canAssert(evidence, assertion)) return true;
  const body = evidence.observation.body;
  return (
    assertion.field === "body" &&
    assertion.operator === "contains" &&
    typeof body === "string" &&
    body.includes("[redacted]") &&
    body.replaceAll("[redacted]", "").trim().length > 0 &&
    !evidence.observation.bodyTruncated &&
    !evidence.observation.blocked?.length
  );
}
const longestFirst = (values: string[]) =>
  [...new Set(values)].sort((a, b) => b.length - a.length);
export function secretVariants(values: string[]) {
  return longestFirst(
    values
      .filter(Boolean)
      .flatMap((value) => [
        value,
        encodeURIComponent(value),
        new URLSearchParams({ value }).toString().slice(6),
        JSON.stringify(value).slice(1, -1),
        value
          .replaceAll("&", "&amp;")
          .replaceAll("<", "&lt;")
          .replaceAll(">", "&gt;")
          .replaceAll('"', "&quot;")
          .replaceAll("'", "&#39;"),
      ]),
  );
}
// The environment's secrets rarely change, so their variants are kept until one
// does. Secrets passed to redact are never kept.
let environment = { values: [] as string[], variants: [] as string[] };
function environmentSecrets() {
  const values = Object.keys(process.env)
    .filter((name) =>
      /KEY|TOKEN|SECRET|PASSWORD|DATABASE_URL|LUX_TARGET_/i.test(name),
    )
    .map((name) => process.env[name] || "")
    .filter((value) => value.length >= 6);
  if (
    values.length !== environment.values.length ||
    values.some((value, index) => value !== environment.values[index])
  )
    environment = { values, variants: secretVariants(values) };
  return environment.variants;
}
export function redact<T>(value: T, extraSecrets: string[] = []): T {
  return redactor(extraSecrets)(value);
}
// Finding the environment's secrets takes longer than cleaning a short text. To
// clean many texts at once, make one of these and use it for all of them.
export type Redact = <T>(value: T) => T;
export function redactor(extraSecrets: string[] = []): Redact {
  const reference = (v: unknown) => {
    if (typeof v !== "string") return false;
    try {
      return /^(?:Bearer )?\{\{(?:secret:[A-Za-z0-9_-]+|env:LUX_TARGET_[A-Z0-9_]+|login:(?:username|password))\}\}$/.test(
        decodeURIComponent(v),
      );
    } catch {
      return false;
    }
  };
  const secrets = extraSecrets.length
    ? longestFirst([...environmentSecrets(), ...secretVariants(extraSecrets)])
    : environmentSecrets();
  const walk = (v: unknown, key = ""): unknown => {
    if (/password|passwd|secret|token|authorization|cookie|api.?key/i.test(key))
      return reference(v) ? v : "[redacted]";
    if (typeof v === "string") {
      if (reference(v)) return v;
      let s = v;
      for (const secret of secrets)
        // Most text holds no secret, so check before rebuilding it.
        if (s.includes(secret))
          s = s
            .split("[redacted]")
            .map((part) => part.split(secret).join("[redacted]"))
            .join("[redacted]");
      return s
        .replace(/\blux_browser_[A-Za-z0-9_-]+\b/g, "[redacted]")
        .replace(/Bearer\s+[^\s"<>]+/gi, (value) =>
          reference(value) ? value : "Bearer [redacted]",
        )
        .replace(
          /((?:token|password|secret|api_key|code)=)([^&\s"<>]*)/gi,
          (_match, prefix: string, value: string) =>
            prefix + (reference(value) ? value : "[redacted]"),
        )
        .replace(
          /("(?:password|secret|token|access_token|refresh_token|api_key)"\s*:\s*")([^"]*)/gi,
          (_match, prefix: string, value: string) =>
            prefix + (reference(value) ? value : "[redacted]"),
        );
    }
    if (Array.isArray(v)) return v.map((x) => walk(x));
    if (v && typeof v === "object")
      return Object.fromEntries(
        Object.entries(v).map(([k, x]) => [k, walk(x, k)]),
      );
    return v;
  };
  return <T>(value: T) => walk(value) as T;
}
export function checkAssertion(
  evidence: Evidence,
  assertion: Assertion,
): boolean {
  const actual = evidence.observation[assertion.field];
  ensure(
    actual !== undefined,
    "Evidence does not contain the assertion field.",
  );
  const value = String(actual);
  const expected = String(assertion.value);
  return assertion.operator === "equals"
    ? value === expected
    : assertion.operator === "contains"
      ? value.includes(expected)
      : !value.includes(expected);
}
export function evaluateAssertion(
  evidence: Evidence,
  assertion: Assertion,
): AssertionComparison {
  const passed = checkAssertion(evidence, assertion);
  const actual = String(redact(evidence.observation[assertion.field]));
  return {
    field: assertion.field,
    operator: assertion.operator,
    expected: String(redact(assertion.value)),
    actual: actual.slice(0, 2000),
    actualTruncated: actual.length > 2000,
    passed,
  };
}

export const continuationSchema = z
  .object({
    requestId: z.string().uuid(),
    expectedContinuation: z.number().int().min(0).max(1000000),
    additionalActions: z
      .number()
      .int()
      .optional()
      .describe("No longer used. Runs stop at their cost and time limits."),
    additionalMinutes: z.number().int().min(1).max(MAX_RUN_MINUTES),
    maxCostCents: agentSchema.shape.maxCostCents.unwrap().optional(),
  })
  .strict();
