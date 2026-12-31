import type { MessageLinks } from "./message-links.ts";
import { isPrivateFinding } from "./shared-finding.ts";
import {
  commandTarget,
  sameProjectOrigin,
  typedAddress,
  typedAddressMessage,
  wholeRepositoryMessage,
} from "./repository-address.ts";
import { modelInput } from "./model-input.ts";
import { COST_LIMIT_NOTICE } from "./run-cost-copy.ts";
import { centsText } from "./pricing.ts";
import { publicReasons } from "./public-reason.ts";
import { modelCommandResult } from "./model-command.ts";
import { discordModelSelectionSchema } from "./discord-model-selection.ts";
import { resolveAdvancedCommand } from "./advanced-command.ts";
import { isPublicAddress } from "./network.ts";
import { localRuntime } from "./runtime.ts";
import { isIP } from "node:net";
import { PROVIDERS, modelProvider, runModel } from "./models.ts";
import type { ModelId, ProviderId } from "./models.ts";
import { providerKeyIdSchema } from "./provider-key-inputs.ts";
import { scheduleEnabled, previewSchedule } from "./schedule.ts";
import {
  scheduleReviewZone,
  scheduleFrequency,
} from "./discord-schedule-review.ts";
import type { FixReview } from "./fix-check.ts";
import {
  recordedRunActivity,
  discordThreadChannel,
} from "./discord-run-activity.ts";
import {
  DISCORD_RUN_PAGE_SIZE,
  filterRunSummaries,
  runSearchSchema,
} from "./discord-run-list.ts";
import { DISCORD_RULE_PAGE_SIZE } from "./discord-forms.ts";
import { chatAgentOption } from "./chat-agent.ts";
import { previewText } from "./chat-preview.ts";
import * as z from "zod";
import { accountLimitsSchema } from "./customer-inputs.ts";
import {
  parseFormSave,
  formVersion,
  agentSettingsRevision,
} from "./agent-settings.ts";
import { safeText } from "./discord-text.ts";
import { reportableFinding } from "./bug-suggestions.ts";
import type { BugSuggestion } from "./bug-suggestions.ts";
export { safeText } from "./discord-text.ts";
import type { AccountLimits, DiscordCard } from "./discord-components.ts";
import { discordSlashCommands } from "./chat-command-catalog.ts";
import {
  agentSchema,
  agentPatchSchema,
  agentDraftSchema,
  ruleSchema,
  ensure,
  UserError,
} from "./domain.ts";
import type {
  Agent,
  Project,
  Run,
  Finding,
  Coverage,
  Resource,
  Activity,
} from "./domain.ts";

export const discordHelp = `Use /lux to choose a command:
${discordSlashCommands
  .filter((command) => !command.hidden)
  .map(({ name, description }) => `/lux ${name} — ${description}`)
  .join("\n")}

Or use /lux command with a text command:
launch <URL> [--model <model>] [--key <key alias>]
run <agent name or ID>
agents · feed · keys · models
model "agent" [model] · default-model [model or reset]
key "agent" <key alias or reset> · default-key <provider> <key alias>
limits [<concurrent runs> [<monthly dollars>]]
api METHOD /path JSON
Keep keys and passwords in Lux settings.`;

// Agent and suggested-fix counts for /lux home. Either count is left out when
// it cannot load, so the panel still opens.
async function homeStatus(api: Pick<LuxDiscordAPI, "request">) {
  const [state, feed] = await Promise.allSettled([
    api.request<{ bounded?: boolean; agents: unknown[] }>("/state"),
    api.request<{ total: number }>("/findings/search", "POST", {
      actionableOnly: true,
      page: 1,
      pageSize: 1,
    }),
  ]);
  const parts: string[] = [];
  if (state.status === "fulfilled" && !state.value.bounded) {
    const count = state.value.agents.length;
    parts.push(`${count} ${count === 1 ? "agent" : "agents"}`);
  }
  if (feed.status === "fulfilled") {
    const count = feed.value.total;
    parts.push(
      count
        ? `${count} ${count === 1 ? "fix" : "fixes"} to review`
        : "No fixes to review",
    );
  }
  return parts.join(" · ");
}

const uuid = z.uuid();
export type DiscordCommand = { name: string; argument: string };
export function parseDiscordCommand(text: string): DiscordCommand {
  ensure(
    text.length <=
      (/^(save-form|create-form|configure|apply-schedule) /i.test(text.trim())
        ? 100000
        : 12000),
    "Command is too long.",
  );
  const value = text.trim();
  if (!value) return { name: "help", argument: "" };
  const [name = "help"] = value.split(/\s+/, 1);
  return {
    name: name.toLowerCase(),
    argument: value.slice(name.length).trim(),
  };
}
// Everyone in the channel reads the answer to these commands. Any other answer,
// and every refusal, goes only to the person who asked.
const CHANNEL_COMMANDS = new Set([
  "activity",
  "agent",
  "agents",
  "apply-schedule",
  "cancel-fix",
  "cancel-schedule",
  "close",
  "commands",
  "configure",
  "confirm-fix",
  "create",
  "create-form",
  "default-model",
  "delete-agent",
  "delete-project",
  "feed",
  "findings",
  "help",
  "home",
  "launch",
  "message",
  "model",
  "models",
  "pause",
  "projects",
  "results",
  "resume",
  "rules",
  "run",
  "runs",
  "runs-search",
  "save-form",
  "settings",
  "start",
  "status",
  "stop",
  "tool-list",
  "verify-fix",
]);
export const privateCommand = (text: string) =>
  !CHANNEL_COMMANDS.has(parseDiscordCommand(text).name);

// A start request returns a run, or a start waiting for an overlapping run.
export function startResult(
  path: string,
  result: unknown,
): { run: Run } | { waiting: string; agentId: string } | undefined {
  const body = result as {
    run?: Run;
    queuedStart?: { message: string; agentId: string };
    queued?: boolean;
    message?: string;
    agentId?: string;
  };
  if (path === "/setup" || /^\/agents\/[^/]+\/copy$/.test(path)) {
    if (body.queuedStart)
      return {
        waiting: body.queuedStart.message,
        agentId: body.queuedStart.agentId,
      };
    return body.run ? { run: body.run } : undefined;
  }
  if (!/^\/agents\/[^/]+\/runs$/.test(path)) return undefined;
  if (body.queued && body.message && body.agentId)
    return { waiting: body.message, agentId: body.agentId };
  return { run: result as Run };
}
export function createInput(argument: string) {
  const parts = argument.split("|");
  ensure(parts.length >= 3, "Use create <URL> | <agent name> | <task>.");
  return createAgentInput(parts[0]!, parts[1], parts.slice(2).join("|"));
}
export function createAgentInput(
  rawUrl: string,
  rawName?: string,
  rawTask?: string,
  rule?: z.infer<typeof ruleSchema>,
) {
  const url = typedAddress(rawUrl);
  ensure(url, typedAddressMessage);
  ensure(
    ["https:", "http:"].includes(url.protocol) &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash,
    "Use an HTTP(S) URL without credentials, query, or fragment.",
  );
  const target = commandTarget(url);
  ensure(target, wholeRepositoryMessage);
  const task = rawTask === undefined ? target.task : rawTask.trim();
  const agent = agentDraftSchema.parse({
    name: rawName === undefined ? target.name.slice(0, 200) : rawName.trim(),
    ...(task === undefined ? {} : { task }),
    rules: rule ? [rule] : [],
    intervalMinutes: 0,
  });
  return { origin: target.origin, agent };
}
export type RunReport = {
  events?: Activity[];
  cost?: { totalEstimatedMicros: number; meteringUnknown: boolean };
  threadUrl?: string | null;
  run: Run;
  findings: Finding[];
  coverage: Coverage[];
  resources: Resource[];
  worker: { state: string; error?: string } | null;
};
export function reportText(report: RunReport, origin: string) {
  const { run, findings, coverage, resources, worker } = report;
  const bugs = findings.filter((f) =>
    ["confirmed", "suspected"].includes(f.status),
  );
  const unresolved = findings.filter((f) =>
    ["candidate", "unresolved"].includes(f.status),
  );
  const { error, stopReason } = publicReasons(run);
  return [
    `${safeText(run.snapshot.agent.name)}: ${run.state}.`,
    `Run: ${run.id}`,
    run.fixCheck || run.nativeCheck
      ? `Fix check: ${run.state === "completed" && !run.uncertainWrite && run.fixResult?.status === "fixed" ? "fixed; the saved expectation passed" : run.state === "completed" && !run.uncertainWrite && run.fixResult?.status === "still_failing" ? "the recorded bug is still present" : "no final verdict yet"}.`
      : bugs.length
        ? `${bugs.length} ${bugs.length === 1 ? "bug" : "bugs"} found:\n${bugs
            .slice(0, 5)
            .map(
              (f) =>
                `• ${f.severity}: ${safeText(f.title).slice(0, 100)} (${f.id})`,
            )
            .join("\n")}`
        : run.state === "blocked"
          ? "The run was blocked."
          : "No bugs found in this run.",
    ...(bugs.length > 5
      ? [
          `Showing 5 of ${bugs.length} bugs. All findings are in the full results.`,
        ]
      : []),
    ...(unresolved.length
      ? [`${unresolved.length} finding(s) still need verification.`]
      : []),
    `Coverage: ${coverage.filter((c) => c.status === "passed").length} passed, ${coverage.filter((c) => c.status === "bug").length} bug, ${coverage.filter((c) => c.status === "blocked").length} blocked, ${coverage.filter((c) => c.status === "planned").length} untested.`,
    `${run.actions} actions. Cleanup: ${resources.filter((r) => r.state !== "complete").length} resource(s) outstanding. Worker: ${worker?.state || "unknown"}.`,
    ...(["stopped", "failed", "blocked"].includes(run.state)
      ? ["This run did not finish everything it planned."]
      : []),
    ...(stopReason
      ? [`Stop reason: ${safeText(stopReason).slice(0, 250)}`]
      : []),
    ...(error ? [`Error: ${safeText(error).slice(0, 250)}`] : []),
    `Full results: ${origin}/#run/${run.id}`,
  ].join("\n");
}

export class LuxDiscordAPI {
  readonly origin: string;
  private token: string;
  constructor(origin: string, token: string) {
    this.origin = origin;
    this.token = token;
    const url = new URL(origin);
    ensure(
      url.origin === origin &&
        !url.username &&
        !url.password &&
        (url.protocol === "https:" ||
          (url.protocol === "http:" &&
            ["127.0.0.1", "localhost", "host.containers.internal"].includes(
              url.hostname,
            ))),
      "Invalid Lux API origin.",
    );
    ensure(
      /^lux_[A-Za-z0-9_-]{43}$/.test(token),
      "A scoped Lux API token is required.",
    );
  }
  async request<T>(
    path: string,
    method = "GET",
    body?: unknown,
    key?: string,
    headers: Record<string, string> = {},
    signal?: AbortSignal,
  ): Promise<T> {
    const response = await fetch(`${this.origin}/api/v1${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.token}`,
        "content-type": "application/json",
        ...(key ? { "idempotency-key": key } : {}),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: "error",
      signal: AbortSignal.any([
        AbortSignal.timeout(20000),
        ...(signal ? [signal] : []),
      ]),
    });
    const data = await response.json();
    if (!response.ok)
      throw new LuxRequestError(
        response.status,
        typeof data.error === "string"
          ? safeText(data.error)
          : `Lux request failed (${response.status}).`,
      );
    return data as T;
  }
}
export class LuxRequestError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
export type BillingKey = {
  provider: string;
  id: string;
  name: string;
  isDefault: boolean;
};
export type CommandResult = {
  links?: MessageLinks;
  channelId?: string;
  text: string;
  runId?: string;
  card?: DiscordCard;
};
export async function executeDiscordCommand(
  api: Pick<LuxDiscordAPI, "request" | "origin"> & {
    links?: (ids: string[]) => Promise<MessageLinks>;
  },
  input: DiscordCommand,
  requestId: string,
): Promise<CommandResult> {
  const result = await commandResult(api, input, requestId);
  if (!api.links) return result;
  const ids: string[] = [];
  const view = result.card;
  if (view && "run" in view) {
    const run = view.run;
    ids.push(run.id, run.agentId);
    const check = run.nativeCheck || run.fixCheck;
    if (check) ids.push(check.findingId);
  }
  if (view?.kind === "findings" && view.finding)
    ids.push(view.finding.duplicateOf || view.finding.id);
  if (view?.kind === "agent" || view?.kind === "settings")
    ids.push(view.agent.id);
  const addresses = /\/#(run|agent|finding)\/([a-f0-9-]{36})/gi;
  for (const match of result.text.matchAll(addresses)) ids.push(match[2]!);
  if (!ids.length) return result;
  const links = await api.links(ids);
  return {
    ...result,
    links,
    text: result.text.replace(
      addresses,
      (
        match: string,
        kind: "run" | "agent" | "finding",
        id: string,
        offset: number,
      ) =>
        result.text.slice(0, offset).endsWith(api.origin)
          ? links.url(kind, id).slice(api.origin.length)
          : match,
    ),
  };
}

async function commandResult(
  api: Pick<LuxDiscordAPI, "request" | "origin">,
  input: DiscordCommand,
  requestId: string,
): Promise<CommandResult> {
  const { name, argument } = input;
  if (name === "default-model-draft") {
    return {
      text: "Default model for new agents.",
      card: {
        kind: "default-model-draft",
        selection: discordModelSelectionSchema.parse(JSON.parse(argument)),
      },
    };
  }
  const id = requestId;
  const key = (step: string) => `discord-${requestId}-${step}`;
  const noArgument = () =>
    ensure(!argument, "This command takes no arguments.");
  const advanced = await resolveAdvancedCommand(
    `${name} ${argument}`,
    async (name) =>
      (
        await api.request<{ items: Agent[] }>("/history/search", "POST", {
          kind: "agent",
          name,
          pageSize: 2,
        })
      ).items,
    {
      // Hosted chat can rule out loopback and private literals before
      // reserving a run. The worker still checks DNS at connection time.
      acceptsLaunchHost: (host) =>
        localRuntime() ||
        (host !== "localhost" && (!isIP(host) || isPublicAddress(host))),
    },
  ).catch((error) => {
    if (error instanceof LuxRequestError) throw error;
    throw new UserError(
      error instanceof Error ? error.message : "Invalid command.",
    );
  });
  if (advanced) {
    const result = await api.request<unknown>(
      advanced.path,
      advanced.method,
      advanced.body,
      key("advanced"),
    );
    const started = startResult(advanced.path, result);
    if (started && "waiting" in started)
      return {
        text: `${started.waiting}\n${api.origin}/#agent/${started.agentId}`,
      };
    const run = started?.run;
    if (run)
      return {
        text: `Run queued.\n${api.origin}/#run/${run.id}`,
        runId: run.id,
        card: { kind: "run", run },
      };
    if (name === "keys" || name === "default-key") {
      const keys = (result as { keys: BillingKey[] }).keys;
      return {
        text: keys.length
          ? keys
              .map(
                (k) =>
                  `${k.provider}: ${safeText(k.name)} (${k.id})${k.isDefault ? " · default" : ""}`,
              )
              .join("\n")
          : "No billing keys saved. Add one in Lux settings.",
        card: { kind: "keys", keys },
      };
    }
    if (name === "key") {
      const agent = result as Agent;
      return {
        text: `${safeText(agent.name)} uses ${agent.providerKeyId ? `billing key ${agent.providerKeyId}` : "the provider default"} for future runs.`,
      };
    }
    if (["models", "model", "default-model", "config"].includes(name)) {
      const text = modelCommandResult(advanced.path, result);
      if (text && name === "default-model") {
        const { model } = result as { model?: ModelId };
        return {
          text: safeText(text),
          card: model
            ? { kind: "default-model", model: runModel(model) }
            : {
                kind: "default-model-draft",
                selection: { state: "needs-model", provider: "openai" },
              },
        };
      }
      if (text) return { text: safeText(text) };
    }
    const json = JSON.stringify(result, null, 2);
    return {
      text: `Command completed.\n${safeText(json).slice(0, 2800)}${json.length > 2800 ? "\nUse the API or CLI for the full response." : ""}`,
    };
  }
  if (name === "feed") {
    const page = argument
      ? z.coerce.number().int().min(0).max(9999).parse(argument)
      : 0;
    const feed = await api.request<{ items: BugSuggestion[]; total: number }>(
      "/findings/search",
      "POST",
      { actionableOnly: true, page: page + 1, pageSize: 2 },
    );
    const excerpt = (value: string) => {
      const text = safeText(value);
      return text.length > 220 ? `${text.slice(0, 219)}…` : text;
    };
    return {
      text: feed.items.length
        ? feed.items
            .map((finding) =>
              isPrivateFinding(finding)
                ? `${safeText(finding.title).slice(0, 200)}\n${api.origin}/#finding/${finding.id}`
                : `${safeText(finding.title).slice(0, 200)}\n${excerpt(finding.impact)}\nSuggested fix: ${excerpt(finding.suggestedFix)}\n${api.origin}/#finding/${finding.id}`,
            )
            .join("\n\n") +
          (feed.total > (page + 1) * 2 ? `\n\nMore: @Lux feed ${page + 1}` : "")
        : "No suggested fixes yet.",
    };
  }
  if (name === "home") {
    noArgument();
    const status = await homeStatus(api);
    return {
      text: status || "Choose an action.",
      card: { kind: "home", ...(status ? { status } : {}) },
    };
  }
  if (name === "help" || name === "commands") {
    noArgument();
    return {
      text: discordHelp,
      ...(name === "help" ? { card: { kind: "help" as const } } : {}),
    };
  }
  if (
    name === "projects" ||
    name === "agents" ||
    name === "runs" ||
    name === "runs-search"
  ) {
    const search =
      name === "runs-search"
        ? runSearchSchema.parse(JSON.parse(argument))
        : undefined;
    const page = search
      ? search.page
      : argument
        ? z.coerce.number().int().min(0).max(100000).parse(argument)
        : 0;
    const state = await api.request<{
      bounded?: boolean;
      projects: Project[];
      agents: Agent[];
      runs: (Pick<Run, "id" | "state" | "createdAt"> & {
        agentName: string;
        agentId?: string;
      })[];
    }>("/state");
    if (name === "agents" && !argument && state.agents.length) {
      const recent = [...state.runs]
        .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
        .find((run) => state.agents.some((agent) => agent.id === run.agentId));
      const agent =
        (recent && state.agents.find((agent) => agent.id === recent.agentId)) ||
        [...state.agents].sort(
          (a, b) =>
            (b.lastRunAt || Date.parse(b.createdAt)) -
            (a.lastRunAt || Date.parse(a.createdAt)),
        )[0]!;
      const project =
        state.projects.find((project) => project.id === agent.projectId) ||
        (await api.request<Project>(`/projects/${agent.projectId}`));
      const option = chatAgentOption(agent, project);
      return {
        text: previewText(option),
        card: {
          kind: "chat-preview",
          agent: option,
          messageId: id,
          chooseAnother: true,
        },
      };
    }
    const runs = filterRunSummaries(state.runs, search);
    const pageSize = name === "runs" || search ? DISCORD_RUN_PAGE_SIZE : 25;
    const records =
      name === "projects"
        ? state.projects
        : name === "agents"
          ? state.agents
          : runs;
    const pageCount = Math.max(1, Math.ceil(records.length / pageSize));
    const currentPage = Math.min(page, pageCount - 1);
    return {
      card:
        name === "projects"
          ? { kind: "projects", projects: state.projects }
          : name === "agents"
            ? {
                kind: "agents",
                agents: state.agents.slice(
                  currentPage * pageSize,
                  (currentPage + 1) * pageSize,
                ),
                page: currentPage,
                total: records.length,
              }
            : {
                kind: "runs",
                runs: runs.slice(
                  currentPage * pageSize,
                  (currentPage + 1) * pageSize,
                ),
                page: currentPage,
                total: records.length,
                ...(search ? { query: search, queryId: id } : {}),
              },
      text: records.length
        ? records
            .slice(currentPage * pageSize, (currentPage + 1) * pageSize)
            .map((r) => `${r.id} — ${safeText("name" in r ? r.name : r.state)}`)
            .join("\n") +
          (records.length > (currentPage + 1) * pageSize
            ? `\nMore: @Lux ${search ? `runs-search ${JSON.stringify({ ...search, page: currentPage + 1 })}` : `${name} ${currentPage + 1}`}`
            : "") +
          (state.bounded
            ? `\nOlder records: api POST /history/search {"kind":"${name === "projects" ? "project" : name === "agents" ? "agent" : "run"}","pageSize":25}`
            : "")
        : `No ${name === "runs-search" ? "runs" : name} yet.`,
    };
  }
  if (["settings", "rules", "tool-list"].includes(name)) {
    const [id, rawPage = "0", ...extra] = argument.split(/\s+/);
    ensure(!extra.length, "Invalid settings request.");
    const agent = await api.request<Agent>(`/agents/${uuid.parse(id)}`);
    const project = await api.request<Project>(`/projects/${agent.projectId}`);
    const size =
      name === "rules"
        ? Math.ceil(agent.rules.length / DISCORD_RULE_PAGE_SIZE)
        : Math.ceil(project.mcps.flatMap((c) => c.tools).length / 5);
    const page = Math.min(
      z.coerce.number().int().min(0).max(100000).parse(rawPage),
      Math.max(0, size - 1),
    );
    return {
      text: "Agent settings",
      card: {
        kind: "settings",
        agent,
        project,
        section:
          name === "rules" ? "rules" : name === "tool-list" ? "tools" : "menu",
        page,
      },
    };
  }
  if (name === "agent") {
    const agent = await api.request<Agent>(`/agents/${uuid.parse(argument)}`);
    const project = await api.request<Project>(`/projects/${agent.projectId}`);
    return {
      text: `${previewText(chatAgentOption(agent, project))}\nAgent: ${agent.id}\n${api.origin}/#agent/${agent.id}`,
      card: {
        kind: "chat-preview",
        agent: chatAgentOption(agent, project),
        messageId: id,
        editable: true,
      },
    };
  }
  if (name === "create-form" && /"start"\s*:\s*true/.test(argument)) {
    // The create form's "Create and run": the same create-and-start request as
    // /lux launch, with the person's model and billing key choices.
    const form = z
      .object({
        url: z.string(),
        instructions: z.string().max(4000).default(""),
        model: z.union([z.literal("default"), modelInput]),
        key: z.union([
          z.literal("default"),
          z
            .string()
            .regex(/^(openai|anthropic|google):/)
            .transform((value) => {
              const [provider, ...alias] = value.split(":");
              return {
                provider: provider as ProviderId,
                id: providerKeyIdSchema.parse(alias.join(":")),
              };
            }),
        ]),
        start: z.literal(true),
      })
      .strict()
      .parse(JSON.parse(argument));
    const { origin, agent } = createAgentInput(
      form.url,
      undefined,
      form.instructions.trim() || undefined,
    );
    if (form.key !== "default" && form.model !== "default")
      ensure(
        modelProvider(form.model) === form.key.provider,
        `Choose a billing key for ${PROVIDERS[modelProvider(form.model)]}, or use your default key.`,
      );
    const path = "/setup";
    const result = await api.request<unknown>(
      path,
      "POST",
      {
        project: { origin },
        agent: {
          ...agent,
          ...(form.model === "default" ? {} : { model: form.model }),
          ...(form.key === "default" ? {} : { providerKeyId: form.key.id }),
        },
        start: true,
        reuseProject: true,
      },
      key("create-start"),
    );
    const started = startResult(path, result);
    if (started && "waiting" in started)
      return {
        text: `${started.waiting}\n${api.origin}/#agent/${started.agentId}`,
      };
    ensure(started?.run, "Lux created the agent but did not start a run.");
    return {
      text: `Run queued.\n${api.origin}/#run/${started.run.id}`,
      runId: started.run.id,
      card: { kind: "run", run: started.run },
    };
  }
  if (name === "create" || name === "create-form") {
    const form =
      name === "create-form"
        ? z
            .union([
              z
                .object({
                  url: z.string(),
                  instructions: z.string().max(4000).default(""),
                })
                .strict(),
              z
                .object({
                  url: z.string(),
                  name: z.string(),
                  task: z.string(),
                  path: z.string(),
                  methods: ruleSchema.shape.methods,
                })
                .strict(),
            ])
            .parse(JSON.parse(argument))
        : undefined;
    const { origin, agent } = form
      ? "instructions" in form
        ? createAgentInput(
            form.url,
            undefined,
            form.instructions.trim() || undefined,
          )
        : createAgentInput(
            form.url,
            form.name,
            form.task,
            ruleSchema.parse({
              path: form.path.trim() || "/*",
              methods: form.methods,
              purpose: "test",
              effect: "resource",
            }),
          )
      : createInput(argument);
    const projects = await api.request<Project[]>("/projects");
    const project =
      projects.find((p) => sameProjectOrigin(p.origin, origin)) ||
      (await api.request<Project>(
        "/projects",
        "POST",
        { origin },
        key("project"),
      ));
    const created = await api.request<Agent>(
      "/agents",
      "POST",
      { ...agent, projectId: project.id },
      key("agent"),
    );
    return {
      card: {
        kind: "chat-preview",
        agent: chatAgentOption(created, project),
        messageId: id,
        editable: true,
      },
      text: `${previewText(chatAgentOption(created, project))}\nAgent: ${created.id}\n${api.origin}/#agent/${created.id}`,
    };
  }
  if (
    name === "configure" ||
    name === "save-form" ||
    name === "apply-schedule"
  ) {
    const boundary = argument.indexOf(" ");
    ensure(boundary > 0, "Use configure <agent ID> <JSON>.");
    const id = uuid.parse(argument.slice(0, boundary));
    const current = await api.request<Agent>(`/agents/${id}`);
    const application =
      name === "apply-schedule"
        ? z
            .object({
              form: z.unknown(),
              base: z.string().regex(/^[a-f0-9]{12}$/),
              revision: z.string().regex(/^[a-f0-9]{12}$/),
            })
            .strict()
            .parse(JSON.parse(argument.slice(boundary).trim()))
        : undefined;
    const formText = application
      ? JSON.stringify(application.form)
      : argument.slice(boundary).trim();
    // The reviewed base is checked atomically by If-Match. Reconstructing the
    // same input also lets the API receipt recover a save whose response was lost.
    let appliedForm: unknown;
    if (application) {
      const form = z.record(z.string(), z.unknown()).parse(application.form);
      const section = z
        .enum(["schedule", "timing", "schedule_limits", "budget"])
        .parse(form.section);
      appliedForm = { ...form, version: formVersion(current, section) };
    }
    let patch: unknown;
    try {
      patch =
        name === "save-form" || application
          ? parseFormSave(
              application ? JSON.stringify(appliedForm) : formText,
              current,
            )
          : JSON.parse(
              argument
                .slice(boundary)
                .trim()
                .replace(/^```(?:json)?\s*|\s*```$/g, ""),
            );
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      throw new Error("Configuration must be valid JSON.");
    }
    const requested = z.record(z.string(), z.unknown()).parse(patch);
    // Native forms can explicitly clear optional settings.
    const cleared = Object.keys(requested).filter(
      (key) => requested[key] === null,
    );
    ensure(
      cleared.every((key) =>
        [
          "providerKeyId",
          "verificationMaxMinutes",
          "cronExpression",
          "scheduleStartAt",
          "scheduleEndAt",
          "maxScheduledRuns",
          "maxScheduledMinutes",
          "maxScheduledCostCents",
          "software",
        ].includes(key),
      ),
      "This setting cannot be cleared.",
    );
    const changes = Object.fromEntries(
      Object.entries(
        agentPatchSchema.parse(
          Object.fromEntries(
            Object.entries(requested).filter(([, value]) => value !== null),
          ),
        ),
      ).filter(([key]) => Object.hasOwn(requested, key)),
    );
    ensure(
      !("projectId" in changes),
      "An agent cannot move to another project.",
    );

    const input = agentSchema.parse(
      Object.fromEntries(
        Object.entries({ ...current, ...changes }).filter(
          ([key]) => !cleared.includes(key),
        ),
      ),
    );
    const project = await api.request<Project>(
      `/projects/${current.projectId}`,
    );
    const candidate = {
      ...current,
      ...input,
      software: input.software,
      cronExpression: input.cronExpression,
      scheduleStartAt: input.scheduleStartAt,
      scheduleEndAt: input.scheduleEndAt,
      maxScheduledRuns: input.maxScheduledRuns,
      maxScheduledMinutes: input.maxScheduledMinutes,
      maxScheduledCostCents: input.maxScheduledCostCents,
    };
    const base = agentSettingsRevision(current, project.origin),
      revision = agentSettingsRevision(candidate, project.origin);
    if (application)
      ensure(
        application.revision === revision,
        "These settings changed. Review the schedule again.",
        409,
      );
    if (
      name === "save-form" &&
      ["schedule", "timing", "schedule_limits", "budget"].includes(
        JSON.parse(formText).section,
      ) &&
      scheduleEnabled(candidate)
    ) {
      const nextRuns = previewSchedule(candidate, Date.now(), 3).map(
        Date.parse,
      );
      ensure(nextRuns.length, "This schedule has no future run.");
      const confirmation = `apply-schedule ${current.id} ${JSON.stringify({ form: JSON.parse(formText), base, revision })}`;
      return {
        text: `${scheduleFrequency(candidate)} · ${scheduleReviewZone(candidate)}\nTarget: ${safeText(project.origin)}\nPer run: ${candidate.maxMinutes} min; projected cost limit $${((candidate.maxCostCents || 0) / 100).toFixed(2)}. ${COST_LIMIT_NOTICE}\nTo ${scheduleEnabled(current) ? "save" : "enable"}, send: ${confirmation}`,
        card: {
          kind: "schedule-review",
          review: {
            agent: candidate,
            target: project.origin,
            reviewId: requestId,
            base,
            revision,
            nextRuns,
            wasEnabled: scheduleEnabled(current),
          },
        },
      };
    }
    const configured = await api.request<Agent>(
      `/agents/${id}`,
      "PUT",
      input,
      application ? key("schedule") : undefined,
      application ? { "if-match": `"${application.base}"` } : undefined,
    );
    return {
      card: {
        kind: "chat-preview",
        agent: chatAgentOption(configured, project),
        messageId: requestId,
        editable: true,
      },
      text: `${previewText(chatAgentOption(configured, project))}\nAgent: ${configured.id}\n${api.origin}/#agent/${configured.id}`,
    };
  }
  if (name === "cancel-schedule") {
    uuid.parse(argument);
    return { text: "Schedule not changed.", card: { kind: "notice" } };
  }
  if (name === "verify-fix") {
    const findingId = uuid.parse(argument);
    const review = await api.request<FixReview>(
      `/findings/${findingId}/verify-fix`,
    );
    ensure(
      discordThreadChannel(review.threadUrl),
      "The original run thread is not ready. Open the finding in Lux to review verification.",
      409,
    );
    return {
      text: `Verify the saved procedure on ${safeText(review.target)}.`,
      channelId: discordThreadChannel(review.threadUrl),
      card: { kind: "fix-review", review: { ...review, findingId } },
    };
  }
  if (name === "cancel-fix") {
    uuid.parse(argument);
    return { text: "Fix check not started.", card: { kind: "notice" } };
  }
  if (name === "confirm-fix") {
    const [findingId, revision, ...extra] = argument.split(/\s+/);
    uuid.parse(findingId);
    ensure(!extra.length, "Invalid fix check confirmation.");
    z.string()
      .regex(/^[a-f0-9]{24}$/)
      .parse(revision);
    const run = await api.request<Run>(
      `/findings/${findingId}/verify-fix`,
      "POST",
      { revision },
      key("run"),
    );
    const report = await api.request<RunReport>(`/runs/${run.id}`);
    return {
      text: "Fix verification queued.",
      runId: run.id,
      channelId: discordThreadChannel(report.threadUrl),
      card: { kind: "run", run, report },
    };
  }
  if (name === "start") {
    const target = uuid.parse(argument);
    const started = startResult(
      `/agents/${target}/runs`,
      await api.request<unknown>(
        `/agents/${target}/runs`,
        "POST",
        {},
        key("run"),
      ),
    )!;
    if ("waiting" in started)
      return { text: `${started.waiting}\n${api.origin}/#agent/${target}` };
    const run = started.run;
    return {
      text: `Run accepted: ${run.id}\nState: ${run.state}. I will post the final results here.\n${api.origin}/#run/${run.id}`,
      runId: run.id,
      card: { kind: "run", run },
    };
  }
  if (name === "findings") {
    const [id, rawPage = "0", ...extra] = argument.split(/\s+/);
    ensure(!extra.length, "Invalid findings request.");
    const report = await api.request<RunReport>(`/runs/${uuid.parse(id)}`);
    const findings = report.findings.filter(reportableFinding);
    const page = Math.min(
      z.coerce.number().int().min(0).max(100000).parse(rawPage),
      Math.max(0, findings.length - 1),
    );
    return {
      text: findings[page]?.title || "No actionable findings saved.",
      channelId: discordThreadChannel(report.threadUrl),
      card: {
        kind: "findings",
        run: report.run,
        finding: findings[page],
        page,
        total: findings.length,
      },
    };
  }
  if (name === "activity") {
    const [runId, rawPage = "0", ...extra] = argument.split(/\s+/);
    ensure(!extra.length, "Invalid activity request.");
    const report = await api.request<RunReport>(`/runs/${uuid.parse(runId)}`);
    const events = recordedRunActivity(report.events);
    const page = Math.min(
      z.coerce.number().int().min(0).max(100000).parse(rawPage),
      Math.max(0, Math.ceil(events.length / 8) - 1),
    );
    return {
      text:
        events
          .slice(page * 8, (page + 1) * 8)
          .map((e) => safeText(e.message))
          .join("\n") || "No recorded activity yet.",
      channelId: discordThreadChannel(report.threadUrl),
      card: {
        kind: "activity",
        run: report.run,
        events: events.slice(page * 8, (page + 1) * 8),
        page,
        total: events.length,
      },
    };
  }
  if (name === "status" || name === "results") {
    const report = await api.request<RunReport>(
      `/runs/${uuid.parse(argument)}`,
    );
    return {
      text: reportText(report, api.origin),
      card: { kind: "run", run: report.run, report },
    };
  }
  if (["pause", "resume", "stop", "message", "close"].includes(name)) {
    const [id, ...words] = argument.split(/\s+/);
    uuid.parse(id);
    const message = words.join(" ");
    ensure(
      name === "message" ? !!message : !message,
      name === "message"
        ? "Include an instruction."
        : "Supply only the run ID.",
    );
    const run = await api.request<Run>(
      `/runs/${id}/control`,
      "POST",
      {
        command: name,
        ...(message ? { message } : {}),
      },
      key("control"),
    );
    return { text: `Run ${run.id}: ${run.state}.`, card: { kind: "run", run } };
  }
  if (name === "preflight") {
    const data = await api.request<{
      ready: boolean;
      checks: { label: string; status: string; detail: string }[];
    }>(`/agents/${uuid.parse(argument)}/preflight`, "POST", {});
    return {
      text: `Ready: ${data.ready ? "yes" : "no"}\n${data.checks.map((c) => `${c.label}: ${c.status} — ${safeText(c.detail)}`).join("\n")}`,
    };
  }
  if (name === "limits") {
    const data = argument
      ? await api.request(
          "/account",
          "PUT",
          accountLimitsSchema.parse(
            await (async () => {
              const values = argument.split(/\s+/);
              ensure(
                values.length === 1 || values.length === 2,
                "Use limits <concurrent runs> [<monthly dollars>].",
              );
              const concurrentRuns =
                accountLimitsSchema.shape.concurrentRuns.parse(
                  Number(values[0]),
                );
              return {
                concurrentRuns,
                monthlyCents:
                  values.length === 2
                    ? Number(values[1]) * 100
                    : (await api.request<AccountLimits>("/account")).limits
                        .monthly_cents,
              };
            })(),
          ),
        )
      : await api.request("/account");
    const usage = data as {
      concurrentRuns?: number;
      monthlyCents?: number;
      remainingCents?: number;
      reservedCents?: number;
      activeRuns?: number;
      concurrent_runs?: number;
      monthly_cents?: number;
    };
    return {
      text: `### Account limits\nConcurrent runs: ${usage.concurrentRuns ?? usage.concurrent_runs}\nMonthly spending limit: ${centsText(usage.monthlyCents ?? usage.monthly_cents ?? 0)}${usage.remainingCents === undefined ? "" : `\nRemaining: ${centsText(usage.remainingCents)}\nHeld for active runs: ${centsText(usage.reservedCents ?? 0)}\nActive runs: ${usage.activeRuns}`}\nUse limits <concurrent runs> <monthly dollars> to set limits within your account allowance. Manage account settings in Lux.`,
    };
  }
  if (name === "delete-agent" || name === "delete-project") {
    const id = uuid.parse(argument);
    await api.request(
      `/${name === "delete-agent" ? "agents" : "projects"}/${id}`,
      "DELETE",
    );
    return {
      text: `Deleted ${name === "delete-agent" ? "agent" : "project"} ${id}. Run history stays saved. Evidence follows account retention.`,
    };
  }
  throw new Error(
    "Unknown command. Mention @Lux help for the supported commands.",
  );
}
