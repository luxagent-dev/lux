import { DEFAULT_MODEL, MODEL_IDS, MODELS } from "./models.ts";
import { MAX_RUN_MINUTES } from "./run-limits.ts";
import { createHash } from "node:crypto";
import {
  LabelBuilder,
  ModalBuilder,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
} from "discord.js";
import { z } from "zod";
import {
  agentSchema,
  ensure,
  ruleSchema,
  scheduleWindowSchema,
} from "./domain.ts";
import type { Agent } from "./domain.ts";
import { HTTP_METHODS } from "./scope.ts";

export const formSections = [
  "basics",
  "instructions",
  "model",
  "budget",
  "guardrails",
  "rule",
  "schedule",
  "timing",
  "schedule_limits",
  "notifications",
  "tools",
] as const;
export type FormSection = (typeof formSections)[number];
export function formVersion(agent: Agent, section: FormSection) {
  const keys = {
    basics: ["name", "role", "task"],
    instructions: ["systemPrompt"],
    model: ["model"],
    budget: ["maxMinutes", "maxActions", "maxFindings", "maxCostCents", "mode"],
    guardrails: ["strictBrowserScope", "requireCleanup", "additionalOrigins"],
    rule: ["rules"],
    schedule: ["intervalMinutes", "cronExpression", "scheduleWindow"],
    timing: [
      "intervalMinutes",
      "cronExpression",
      "scheduleTimeZone",
      "scheduleStartAt",
      "scheduleEndAt",
      "maxScheduledRuns",
    ],
    schedule_limits: [
      "maxScheduledMinutes",
      "maxScheduledCostCents",
      "stopOnFinding",
    ],
    notifications: ["notificationEvents"],
    tools: ["mcpTools"],
  }[section];
  return createHash("sha256")
    .update(JSON.stringify(keys.map((key) => agent[key as keyof Agent])))
    .digest("hex")
    .slice(0, 12);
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
export function createAgentModal() {
  return new ModalBuilder()
    .setCustomId("lux:form-create-v2")
    .setTitle("Create agent")
    .addLabelComponents(
      discordField("url", "Target URL", "", 500),
      discordField("name", "Agent name"),
      discordField("task", "What should this agent test?", "", 4000),
      discordField(
        "path",
        "Allowed path (optional)",
        "",
        1000,
        false,
        "Blank permits all paths. /payments/* permits a prefix. Add more rules in Edit.",
      ),
      methods(HTTP_METHODS),
    );
}
export function agentForm(section: FormSection, agent: Agent, index = 0) {
  const modal = new ModalBuilder().setCustomId(
    `lux:form-${section}:${agent.id}:${formVersion(agent, section)}:${index}`,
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
    modal.setTitle("Choose a model").addLabelComponents(
      select(
        "model",
        "Model for new runs",
        MODEL_IDS.map((id) => [id, MODELS[id].name] as const),
        [agent.model || DEFAULT_MODEL],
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
        [String(agent.requireCleanup !== false)],
      ),
    );
  } else if (section === "budget") {
    modal.setTitle("Edit run limits and test mode").addLabelComponents(
      discordField(
        "minutes",
        "Maximum minutes (scoped runs)",
        String(agent.maxMinutes),
        4,
      ),
      discordField(
        "actions",
        "Maximum actions (scoped runs)",
        String(agent.maxActions),
        4,
      ),
      discordField(
        "findings",
        "Maximum findings (scoped runs)",
        String(agent.maxFindings),
        2,
      ),
      discordField(
        "costCents",
        "Projected cost limit in cents",
        String(agent.maxCostCents ?? 100),
        6,
      ),
      select(
        "mode",
        "When should the run stop?",
        [
          ["first", "Stop at the first confirmed bug"],
          ["coverage", "Complete scoped coverage, within limits"],
          ["vanilla", "Run a vanilla agent with a cost limit"],
        ],
        [agent.mode],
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
        "Stop after a confirmed bug",
        [
          ["false", "No"],
          ["true", "Yes"],
        ],
        [String(agent.stopOnFinding ?? false)],
      ),
    );
  } else if (section === "notifications") {
    modal.setTitle("Notification choices").addLabelComponents(
      ...(
        [
          "finding.confirmed",
          "finding.suspected",
          "run.failed",
          "schedule.completed",
          "run.thread",
        ] as const
      ).map((event) =>
        select(
          event,
          event === "finding.confirmed"
            ? "Confirmed bugs"
            : event === "finding.suspected"
              ? "Suspected issues"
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
              (
                agent.notificationEvents ?? [
                  "finding.confirmed",
                  "finding.suspected",
                ]
              ).includes(event),
            ),
          ],
        ),
      ),
    );
  } else {
    // Each entry fits a 100-character connection and a 200-character tool name. Splitting by entries preserves every permitted tool.
    modal
      .setTitle("Edit allowed MCP tools")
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
      );
  }
  return modal;
}
export function parseFormSave(argument: string, agent: Agent) {
  const data = z
    .object({
      section: z.enum(formSections),
      version: z.string(),
      index: z.number().int().min(0).max(99),
      values: z.record(z.string(), z.unknown()),
      remove: z.boolean().optional(),
    })
    .strict()
    .parse(JSON.parse(argument));
  ensure(
    data.version === formVersion(agent, data.section),
    "These settings changed after this form opened. Open Edit again to use the current settings.",
    409,
  );
  const values = { ...data.values };
  if (data.section === "basics" && Object.hasOwn(values, "taskParts")) {
    const parts = z
      .array(z.string().max(4000))
      .length(3)
      .parse(values.taskParts);
    const unchanged = parts.every(
      (part, i) =>
        part.trim() === agent.task.slice(i * 4000, (i + 1) * 4000).trim(),
    );
    values.task = unchanged
      ? agent.task
      : parts.filter((part) => part.trim()).join("\n");
    delete values.taskParts;
  }
  if (data.section === "rule") {
    const rules = agent.rules.slice();
    ensure(
      data.index <= rules.length && (!data.remove || data.index < rules.length),
      "This scope rule is unavailable.",
    );
    if (data.remove) rules.splice(data.index, 1);
    else
      rules.splice(
        data.index,
        data.index === rules.length ? 0 : 1,
        ruleSchema.parse(values),
      );
    // An empty array has a broad default in the API. Never turn deletion into wider permission.
    ensure(
      rules.length > 0,
      "Keep at least one scope rule. Edit the last rule instead of removing it.",
    );
    return { rules };
  }
  const keys = {
    basics: ["name", "role", "task"],
    instructions: ["systemPrompt"],
    model: ["model"],
    budget: ["maxMinutes", "maxActions", "maxFindings", "maxCostCents", "mode"],
    guardrails: ["strictBrowserScope", "requireCleanup", "additionalOrigins"],
    schedule: ["intervalMinutes", "cronExpression", "scheduleWindow"],
    timing: [
      "intervalMinutes",
      "cronExpression",
      "scheduleTimeZone",
      "scheduleStartAt",
      "scheduleEndAt",
      "maxScheduledRuns",
    ],
    schedule_limits: [
      "maxScheduledMinutes",
      "maxScheduledCostCents",
      "stopOnFinding",
    ],
    notifications: ["notificationEvents"],
    tools: ["mcpTools"],
  }[data.section];
  ensure(
    Object.keys(values).every((key) => keys.includes(key)),
    "This form cannot change other settings.",
  );
  const clearable = new Set([
    "cronExpression",
    "scheduleStartAt",
    "scheduleEndAt",
    "maxScheduledRuns",
    "maxScheduledMinutes",
    "maxScheduledCostCents",
  ]);
  const present = Object.fromEntries(
    Object.entries(values).filter(([, value]) => value !== null),
  );
  const parsed = z.object(agentSchema.shape).partial().strict().parse(present);
  return Object.fromEntries([
    ...Object.entries(parsed).filter(([key]) => Object.hasOwn(values, key)),
    ...Object.entries(values).filter(
      ([key, value]) => value === null && clearable.has(key),
    ),
  ]);
}
export function agentFormCommand(
  customId: string,
  get: (id: string) => string,
  selections: (id: string) => readonly string[],
) {
  if (customId === "lux:form-create-v2")
    return `create-form ${JSON.stringify({ url: get("url"), name: get("name"), task: get("task"), path: get("path"), methods: selections("methods") })}`;
  const [prefix, action, target, version, rawIndex, ...extra] =
    customId.split(":");
  ensure(prefix === "lux" && !extra.length, "Invalid Lux form.");
  const section = z.enum(formSections).parse(action?.replace(/^form-/, ""));
  z.uuid().parse(target);
  z.string()
    .regex(/^[a-f0-9]{12}$/)
    .parse(version);
  const index = z.coerce.number().int().min(0).max(99).parse(rawIndex);
  const number = (id: string, min: number, max: number) =>
    z.coerce.number().int().min(min).max(max).parse(get(id));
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
                maxActions: number("actions", 5, 1000),
                maxFindings: number("findings", 1, 50),
                maxCostCents: number("costCents", 1, 100000),
                mode: one("mode"),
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
                      }
                    : section === "notifications"
                      ? {
                          notificationEvents: (
                            [
                              "finding.confirmed",
                              "finding.suspected",
                              "run.failed",
                              "schedule.completed",
                              "run.thread",
                            ] as const
                          ).filter((event) => one(event) === "true"),
                        }
                      : section === "model"
                        ? { model: one("model") }
                        : {
                            mcpTools: [0, 1, 2, 3].flatMap((i) =>
                              get(`tools${i}`)
                                .split(/\r?\n/)
                                .map((v) => v.trim())
                                .filter(Boolean),
                            ),
                          };
  return `save-form ${target} ${JSON.stringify({ section, version, index, values, ...(section === "rule" ? { remove: z.enum(["save", "remove"]).parse(one("operation")) === "remove" } : {}) })}`;
}
