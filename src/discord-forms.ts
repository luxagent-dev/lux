import { modelInput } from "./model-input.ts";
import { CLI_IDS, cliLabel } from "./cli-catalog.ts";
import type { FileMetadata } from "./project-files.ts";
import { COST_LIMIT_NOTICE } from "./run-cost-copy.ts";
import {
  MODEL_IDS,
  runModel,
  MODELS,
  PROVIDERS,
  modelProvider,
} from "./models.ts";
import type { ModelId, ProviderId } from "./models.ts";
import { EXECUTIONS } from "./execution.ts";
import { availableExecutions } from "./execution-readiness.ts";
import { MAX_RUN_MINUTES } from "./run-limits.ts";
import {
  LabelBuilder,
  ModalBuilder,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
} from "discord.js";
import * as z from "zod";
import { ensure, ruleSchema, scheduleWindowSchema } from "./domain.ts";
import type { Agent } from "./domain.ts";
import { bugAlertEvents, savedAlerts, shownAlerts } from "./bug-alerts.ts";
import { HTTP_METHODS } from "./scope.ts";

import { formSections, formVersion } from "./agent-settings.ts";
import type { FormSection } from "./agent-settings.ts";
export { formSections, formVersion, parseFormSave } from "./agent-settings.ts";
export type { FormSection } from "./agent-settings.ts";

export const DISCORD_RULE_PAGE_SIZE = 5;
export const settingsSections = [
  { value: "basics", label: "Name, role, task" },
  { value: "instructions", label: "Instructions" },
  { value: "rules", label: "Scope" },
  { value: "guardrails", label: "Guardrails" },
  { value: "budget", label: "Run limits" },
  { value: "model", label: "Model and execution" },
  { value: "tool-list", label: "MCP tools" },
  { value: "files", label: "Files" },
  { value: "clis", label: "CLIs" },
  { value: "timing", label: "Schedule" },
  { value: "schedule", label: "Interval and windows" },
  { value: "schedule_limits", label: "Schedule limits" },
  { value: "notifications", label: "Notifications" },
] as const;
export function selectedSettingsSection(values: readonly string[]) {
  return z
    .array(z.enum(settingsSections.map((section) => section.value)))
    .length(1)
    .parse(values)[0]!;
}

export function discordField(
  id: string,
  label: string,
  value = "",
  max = 200,
  required = true,
  description?: string,
) {
  const input = new TextInputBuilder()
    .setCustomId(id)
    .setStyle(max > 1000 ? TextInputStyle.Paragraph : TextInputStyle.Short)
    .setRequired(required)
    .setMaxLength(max);
  if (value) input.setValue(value);
  const result = new LabelBuilder()
    .setLabel(label)
    .setTextInputComponent(input);
  if (description) result.setDescription(description);
  return result;
}
function select(
  id: string,
  label: string,
  choices: readonly (readonly [string, string])[],
  selected: readonly string[],
  multiple = false,
  description?: string,
) {
  const input = new StringSelectMenuBuilder()
    .setCustomId(id)
    .setMinValues(1)
    .setMaxValues(multiple ? choices.length : 1)
    .setRequired(true)
    .addOptions(
      choices.map(([value, label]) => ({
        value,
        label,
        default: selected.includes(value),
      })),
    );
  const result = new LabelBuilder()
    .setLabel(label)
    .setStringSelectMenuComponent(input);
  if (description) result.setDescription(description);
  return result;
}
const methods = (selected: readonly string[]) =>
  select(
    "methods",
    "Allowed HTTP methods",
    HTTP_METHODS.map((m) => [m, m]),
    selected,
    true,
    "GET/HEAD read data. Other methods can change data. Cleanup registration is optional unless enabled.",
  );
// What the create form can preselect. Without it (a failed or slow lookup) the
// form still opens and both choices follow the account defaults.
export type CreateAgentOptions = {
  defaultModel?: ModelId;
  keys: { provider: string; id: string; name: string; isDefault: boolean }[];
};
const createOptionsSchema = z.object({
  model: modelInput.optional(),
  keys: z
    .array(
      z.object({
        provider: z.enum(
          Object.keys(PROVIDERS) as [ProviderId, ...ProviderId[]],
        ),
        id: z.string().min(1).max(40),
        name: z.string().min(1).max(200),
        isDefault: z.boolean(),
      }),
    )
    .default([]),
});
export async function createAgentModalOptions(
  api: { request<T>(path: string): Promise<T> },
  timeoutMs = 1500,
): Promise<CreateAgentOptions | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const [defaults, saved] = await Promise.race([
      Promise.all([
        api.request<{ model?: string }>("/account/launch-defaults"),
        api.request<{ keys?: unknown }>("/account/provider-keys"),
      ]),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("timeout")), timeoutMs);
      }),
    ]);
    const parsed = createOptionsSchema.parse({
      model: defaults.model,
      keys: saved.keys,
    });
    return { defaultModel: parsed.model, keys: parsed.keys };
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}
// Discord shows at most 25 options. The default comes first; the rest take the
// newest models from each provider in turn. Older models stay available
// through /lux model and the web app.
function createModelChoices(defaultModel?: ModelId) {
  const first: [string, string] = defaultModel
    ? [defaultModel, `${MODELS[defaultModel].name} (your default)`]
    : ["default", "Your default model"];
  const queues = Object.keys(PROVIDERS).map((provider) =>
    MODEL_IDS.filter(
      (id) => modelProvider(id) === provider && id !== defaultModel,
    ),
  );
  const rest: [string, string][] = [];
  while (rest.length < 24 && queues.some((queue) => queue.length))
    for (const queue of queues) {
      const id = queue.shift();
      if (id && rest.length < 24) rest.push([id, MODELS[id].name]);
    }
  return { choices: [first, ...rest], selected: first[0] };
}
export function createAgentModal(options?: CreateAgentOptions) {
  const models = createModelChoices(options?.defaultModel);
  const keys: [string, string][] = [
    ["default", "Your default key"],
    ...(options?.keys || [])
      .slice(0, 24)
      .map(
        (key) =>
          [
            `${key.provider}:${key.id}`,
            `${key.name.slice(0, 80)} (${PROVIDERS[key.provider as ProviderId]})`,
          ] as [string, string],
      ),
  ];
  return new ModalBuilder()
    .setCustomId("lux:form-create-v4")
    .setTitle("New investigation")
    .addLabelComponents(
      discordField("url", "GitHub repository or app address", "", 500),
      discordField(
        "instructions",
        "What to test in an app",
        "",
        4000,
        false,
        "Optional. Leave blank for a repository. Lux decides what to look for.",
      ),
      select("model", "Model", models.choices, [models.selected]),
      select("key", "Billing key", keys, ["default"]),
    );
}
export function agentForm(
  section: FormSection,
  agent: Agent,
  index = 0,
  files: FileMetadata[] = [],
) {
  const modal = new ModalBuilder().setCustomId(
    `lux:form-${section === "budget" ? "budget-dollars" : section}:${agent.id}:${formVersion(agent, section)}:${index}`,
  );
  if (section === "basics") {
    modal
      .setTitle("Edit name, role, and task")
      .addLabelComponents(
        discordField("name", "Agent name", agent.name),
        discordField("role", "Role", agent.role),
        ...[0, 1, 2].map((i) =>
          discordField(
            `task${i}`,
            `Task — part ${i + 1} of 3${i ? " (optional)" : ""}`,
            agent.task.slice(i * 4000, (i + 1) * 4000),
            4000,
            i === 0,
            "Edited parts join with line breaks. Total: 12000 characters. Unchanged tasks keep their exact text.",
          ),
        ),
      );
  } else if (section === "instructions") {
    modal
      .setTitle("Additional instructions")
      .addLabelComponents(
        ...[0, 1, 2].map((i) =>
          discordField(
            `systemPrompt${i}`,
            `Instructions (${i + 1}/3)`,
            (agent.systemPrompt ?? "").slice(i * 4000, (i + 1) * 4000),
            4000,
            false,
          ),
        ),
      );
  } else if (section === "model") {
    const executions = availableExecutions();
    modal.setTitle("Model and execution").addLabelComponents(
      ...Object.entries(PROVIDERS).map(([provider, name]) =>
        select(
          `model_${provider}`,
          `${name} model`,
          [
            ["unchanged", "Keep current model"],
            ...MODEL_IDS.filter((id) => modelProvider(id) === provider).map(
              (id) => [id, MODELS[id].name] as const,
            ),
          ],
          ["unchanged"],
          false,
          `Current: ${MODELS[runModel(agent.model)].name}. Choose a model in one provider only.`,
        ),
      ),
      ...(executions.length > 1 || agent.execution === "local_worker"
        ? [
            select(
              "execution",
              "Execution for new runs",
              executions.map((id) => [id, EXECUTIONS[id]] as const),
              [agent.execution || "openai_hosted"],
              false,
              executions.includes("local_worker")
                ? "Local workers run in Podman on the computer running Lux."
                : "Local worker is unavailable here. Choose Hosted sandbox.",
            ),
          ]
        : []),
      discordField(
        "billing_key",
        "Billing key alias",
        agent.providerKeyId || "reset",
        40,
        false,
      ),
    );
  } else if (section === "guardrails") {
    modal.setTitle("Optional guardrails").addLabelComponents(
      discordField(
        "origins",
        "Additional approved origins",
        (agent.additionalOrigins ?? []).join("\n"),
        4000,
        false,
        "One URL per line. These sites can receive the test credentials.",
      ),
      select(
        "strictBrowserScope",
        "Restrict page dependencies to test scope",
        [
          ["false", "Allow public dependencies"],
          ["true", "Use test scope"],
        ],
        [String(agent.strictBrowserScope ?? false)],
      ),
      select(
        "requireCleanup",
        "Require cleanup registration before writes",
        [
          ["false", "Optional"],
          ["true", "Required"],
        ],
        [String(agent.requireCleanup)],
      ),
    );
  } else if (section === "budget") {
    modal
      .setTitle("Run limits")
      .addLabelComponents(
        discordField(
          "minutes",
          "Maximum minutes (scoped runs)",
          String(agent.maxMinutes),
          4,
        ),
        discordField(
          "findings",
          "Maximum findings",
          String(agent.maxFindings),
          2,
        ),
        discordField(
          "costDollars",
          "Projected cost limit ($)",
          (agent.maxCostCents / 100).toFixed(2),
          7,
          true,
          COST_LIMIT_NOTICE,
        ),
        discordField(
          "verificationMinutes",
          "Verification time (minutes)",
          agent.verificationMaxMinutes === undefined
            ? ""
            : String(agent.verificationMaxMinutes),
          4,
          false,
          "Uses the account default when empty.",
        ),
      );
  } else if (section === "rule") {
    ensure(
      Number.isInteger(index) &&
        index >= 0 &&
        index <= agent.rules.length &&
        index < 100,
      "This scope rule is unavailable. Open Scope again.",
    );
    const rule = agent.rules[index];
    modal
      .setTitle(rule ? "Edit scope rule" : "Add scope rule")
      .addLabelComponents(
        discordField(
          "path",
          "Allowed path",
          rule?.path ?? "/",
          1000,
          true,
          "Use / for the homepage only, /* for all paths, or /payments/* for a path prefix.",
        ),
        methods(rule?.methods ?? ["GET", "HEAD"]),
        select(
          "purpose",
          "Rule purpose",
          [
            ["test", "Test this path"],
            ["support", "Support only, such as login or cleanup"],
          ],
          [rule?.purpose ?? "test"],
        ),
        select(
          "effect",
          "Write effect",
          [
            ["resource", "Creates or changes resources; cleanup required"],
            ["session", "Session only, such as login or logout"],
          ],
          [rule?.effect ?? "resource"],
        ),
        select(
          "operation",
          "Save or remove this rule",
          rule
            ? [
                ["save", "Save this rule"],
                ["remove", "Remove this rule"],
              ]
            : [["save", "Add this rule"]],
          ["save"],
        ),
      );
  } else if (section === "schedule") {
    modal.setTitle("Schedule — saving can enable runs").addLabelComponents(
      discordField(
        "interval",
        "Run interval in minutes (0 = off)",
        String(agent.intervalMinutes),
        5,
        true,
        "Above 0 enables repeated runs within account limits. Maximum interval: 10080.",
      ),
      select(
        "days",
        "Allowed days (UTC)",
        [
          "Sunday",
          "Monday",
          "Tuesday",
          "Wednesday",
          "Thursday",
          "Friday",
          "Saturday",
        ].map((d, i) => [String(i), d]),
        agent.scheduleWindow.days.map(String),
        true,
      ),
      discordField(
        "start",
        "Start time, UTC (HH:MM)",
        agent.scheduleWindow.start,
        5,
      ),
      discordField(
        "end",
        "End time, UTC (HH:MM, up to 24:00)",
        agent.scheduleWindow.end,
        5,
      ),
      discordField(
        "monthly",
        "Maximum scheduled runs per month (1–1000)",
        String(agent.scheduleWindow.maxRunsPerMonth),
        4,
      ),
    );
  } else if (section === "timing") {
    modal
      .setTitle("Cron and finite schedule")
      .addLabelComponents(
        discordField(
          "cron",
          "Cron expression (blank for interval)",
          agent.cronExpression ?? "",
          100,
          false,
          "Five fields: minute hour day month weekday. Add x4 for four runs.",
        ),
        discordField("zone", "Time zone", agent.scheduleTimeZone ?? "UTC", 100),
        discordField(
          "startAt",
          "Start at, ISO time (optional)",
          agent.scheduleStartAt ?? "",
          40,
          false,
        ),
        discordField(
          "endAt",
          "End at, ISO time (optional)",
          agent.scheduleEndAt ?? "",
          40,
          false,
        ),
        discordField(
          "total",
          "Total scheduled runs (optional)",
          String(agent.maxScheduledRuns ?? ""),
          4,
          false,
        ),
      );
  } else if (section === "schedule_limits") {
    modal.setTitle("Schedule limits").addLabelComponents(
      discordField(
        "totalMinutes",
        "Total reserved minutes (optional)",
        String(agent.maxScheduledMinutes ?? ""),
        6,
        false,
      ),
      discordField(
        "totalCost",
        "Total cost capacity in cents (optional)",
        String(agent.maxScheduledCostCents ?? ""),
        8,
        false,
      ),
      select(
        "stopOnFinding",
        "Stop after a bug is found",
        [
          ["false", "No"],
          ["true", "Yes"],
        ],
        [String(agent.stopOnFinding ?? false)],
      ),
      select(
        "schedulePayment",
        "Pay with",
        [
          ["customer_key", "Your AI key"],
          ["prepaid", "Lux credits (Claude models only)"],
        ],
        [agent.schedulePaymentMethod ?? "customer_key"],
      ),
    );
  } else if (section === "clis") {
    const input = new StringSelectMenuBuilder()
      .setCustomId("clis")
      .setMinValues(0)
      .setMaxValues(3)
      .setRequired(false)
      .addOptions(
        CLI_IDS.map((id) => ({
          value: id,
          label: cliLabel(id),
          default: agent.software?.clis?.includes(id) || false,
        })),
      );
    modal
      .setTitle("Select CLIs")
      .addLabelComponents(
        new LabelBuilder()
          .setLabel("CLIs for this agent")
          .setStringSelectMenuComponent(input),
      );
  } else if (section === "files") {
    const input = new StringSelectMenuBuilder()
      .setCustomId("inputFiles")
      .setMinValues(0)
      .setMaxValues(Math.min(4, files.length || 1))
      .setRequired(false);
    input.addOptions(
      files.length
        ? files.map((file) => ({
            label: file.name.slice(0, 100),
            description: file.id,
            value: file.id,
            default: agent.inputFiles?.includes(file.id) || false,
          }))
        : [{ label: "No uploaded files", value: "none" }],
    );
    modal
      .setTitle("Select files")
      .addLabelComponents(
        new LabelBuilder()
          .setLabel("Files for this agent")
          .setDescription(
            "Select up to four. Upload files in the Lux agent editor.",
          )
          .setStringSelectMenuComponent(input),
      );
  } else if (section === "notifications") {
    modal.setTitle("Notification choices").addLabelComponents(
      ...(
        [
          "finding.confirmed",
          "run.failed",
          "schedule.completed",
          "run.thread",
        ] as const
      ).map((event) =>
        select(
          event,
          event === "finding.confirmed"
            ? "Bugs found"
            : event === "run.failed"
              ? "Failed runs"
              : event === "run.thread"
                ? "Run threads"
                : "Schedule completion",
          [
            ["true", "Send"],
            ["false", "Do not send"],
          ],
          [
            String(
              shownAlerts(agent.notificationEvents ?? bugAlertEvents).includes(
                event,
              ),
            ),
          ],
        ),
      ),
    );
  } else {
    // Each entry fits a 100-character connection and a 200-character tool name. Splitting by entries preserves every permitted tool.
    modal
      .setTitle("Edit tools and API tokens")
      .addLabelComponents(
        ...[0, 1, 2, 3].map((i) =>
          discordField(
            `tools${i}`,
            `Allowed MCP tools — part ${i + 1} (optional)`,
            agent.mcpTools.slice(i * 13, (i + 1) * 13).join("\n"),
            4000,
            false,
            "One configured connection/tool per line. Leave all parts blank to allow none.",
          ),
        ),
        discordField(
          "apiCredentials",
          "Saved API token names (optional)",
          (agent.apiCredentials || []).join("\n"),
          1000,
          false,
          "One saved project token name per line. Never enter token values.",
        ),
      );
  }
  return modal;
}
export function agentFormCommand(
  customId: string,
  get: (id: string) => string,
  selections: (id: string) => readonly string[],
) {
  if (customId === "lux:form-create-v4") {
    const one = (id: string) =>
      z.array(z.string()).length(1).parse(selections(id))[0]!;
    return `create-form ${JSON.stringify({ url: get("url"), instructions: get("instructions"), model: one("model"), key: one("key"), start: true })}`;
  }
  if (customId === "lux:form-create-v3")
    return `create-form ${JSON.stringify({ url: get("url"), instructions: get("instructions") })}`;
  if (customId === "lux:form-create-v2")
    return `create-form ${JSON.stringify({ url: get("url"), name: get("name"), task: get("task"), path: get("path"), methods: selections("methods") })}`;
  const [prefix, action, target, version, rawIndex, ...extra] =
    customId.split(":");
  ensure(prefix === "lux" && !extra.length, "Invalid Lux form.");
  const section = z
    .enum(formSections)
    .parse(
      action === "form-budget-dollars"
        ? "budget"
        : action?.replace(/^form-/, ""),
    );
  z.uuid().parse(target);
  z.string()
    .regex(/^[a-f0-9]{12}$/)
    .parse(version);
  const selectedModels =
    section === "model"
      ? [
          "model",
          ...Object.keys(PROVIDERS).map((provider) => `model_${provider}`),
        ]
          .flatMap((id) => selections(id))
          .filter((value) => value !== "unchanged")
      : [];
  ensure(selectedModels.length <= 1, "Choose a model in one provider only.");
  const index = z.coerce.number().int().min(0).max(99).parse(rawIndex);
  const number = (id: string, min: number, max: number) =>
    z.coerce.number().int().min(min).max(max).parse(get(id));
  const costDollars = () => {
    const input = get("costDollars").trim();
    ensure(
      /^(?:\d+(?:\.\d{1,2})?|\.\d{1,2})$/.test(input),
      "Enter a dollar amount with at most two decimal places.",
    );
    const [dollars = "0", cents = ""] = input.split(".");
    return z
      .number()
      .int()
      .min(1)
      .max(100000)
      .parse(Number(dollars) * 100 + Number(cents.padEnd(2, "0")));
  };
  const optionalNumber = (id: string, max: number) =>
    get(id).trim() ? number(id, 1, max) : null;
  const one = (id: string) =>
    z.array(z.string()).length(1).parse(selections(id))[0];
  const values =
    section === "instructions"
      ? {
          systemPrompt: [0, 1, 2]
            .map((i) => get(`systemPrompt${i}`))
            .join("")
            .trim(),
        }
      : section === "basics"
        ? {
            name: get("name"),
            role: get("role"),
            taskParts: [0, 1, 2].map((i) => get(`task${i}`)),
          }
        : section === "guardrails"
          ? {
              additionalOrigins: (get("origins") ?? "")
                .split(/\r?\n/)
                .map((value) => value.trim())
                .filter(Boolean),
              strictBrowserScope:
                z.enum(["true", "false"]).parse(one("strictBrowserScope")) ===
                "true",
              requireCleanup:
                z.enum(["true", "false"]).parse(one("requireCleanup")) ===
                "true",
            }
          : section === "budget"
            ? {
                maxMinutes: number("minutes", 1, MAX_RUN_MINUTES),
                ...(get("verificationMinutes") === undefined
                  ? {}
                  : {
                      verificationMaxMinutes: get("verificationMinutes").trim()
                        ? number("verificationMinutes", 1, MAX_RUN_MINUTES)
                        : null,
                    }),
                maxFindings: number("findings", 1, 50),
                maxCostCents:
                  action === "form-budget-dollars"
                    ? costDollars()
                    : number("costCents", 1, 100000),
                mode: number("findings", 1, 50) === 1 ? "first" : "coverage",
              }
            : section === "rule"
              ? ruleSchema.parse({
                  path: get("path"),
                  methods: selections("methods"),
                  purpose: one("purpose"),
                  effect: one("effect"),
                })
              : section === "schedule"
                ? {
                    intervalMinutes: number("interval", 0, 10080),
                    ...(number("interval", 0, 10080) > 0
                      ? { cronExpression: null }
                      : {}),
                    scheduleWindow: scheduleWindowSchema.parse({
                      days: selections("days").map(Number),
                      start: get("start"),
                      end: get("end"),
                      maxRunsPerMonth: number("monthly", 1, 1000),
                    }),
                  }
                : section === "timing"
                  ? {
                      cronExpression: get("cron").trim() || null,
                      ...(get("cron").trim() ? { intervalMinutes: 0 } : {}),
                      scheduleTimeZone: get("zone"),
                      scheduleStartAt: get("startAt").trim() || null,
                      scheduleEndAt: get("endAt").trim() || null,
                      maxScheduledRuns: optionalNumber("total", 1000),
                    }
                  : section === "schedule_limits"
                    ? {
                        maxScheduledMinutes: optionalNumber(
                          "totalMinutes",
                          250000,
                        ),
                        maxScheduledCostCents: optionalNumber(
                          "totalCost",
                          10000000,
                        ),
                        stopOnFinding: one("stopOnFinding") === "true",
                        // A form that opened before this choice existed.
                        ...(selections("schedulePayment").length
                          ? { schedulePaymentMethod: one("schedulePayment") }
                          : {}),
                      }
                    : section === "notifications"
                      ? {
                          notificationEvents: savedAlerts(
                            [
                              "finding.confirmed",
                              "run.failed",
                              "schedule.completed",
                              "run.thread",
                            ].filter((event) => one(event) === "true"),
                          ),
                        }
                      : section === "model"
                        ? {
                            providerKeyId:
                              get("billing_key").trim() &&
                              get("billing_key").trim() !== "reset"
                                ? get("billing_key").trim()
                                : null,
                            ...(selectedModels.length
                              ? { model: selectedModels[0] }
                              : {}),
                            ...(selections("execution").length
                              ? { execution: one("execution") }
                              : {}),
                          }
                        : section === "clis"
                          ? { clis: selections("clis") }
                          : section === "files"
                            ? {
                                inputFiles: selections("inputFiles")
                                  .filter((id) => id !== "none")
                                  .map((id) => z.string().uuid().parse(id)),
                              }
                            : {
                                apiCredentials: (get("apiCredentials") || "")
                                  .split(/\r?\n/)
                                  .map((value) => value.trim())
                                  .filter(Boolean),
                                mcpTools: [0, 1, 2, 3].flatMap((i) =>
                                  get(`tools${i}`)
                                    .split(/\r?\n/)
                                    .map((v) => v.trim())
                                    .filter(Boolean),
                                ),
                              };
  return `save-form ${target} ${JSON.stringify({ section, version, index, values, ...(section === "rule" ? { remove: z.enum(["save", "remove"]).parse(one("operation")) === "remove" } : {}) })}`;
}
