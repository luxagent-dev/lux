import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ContainerBuilder,
  LabelBuilder,
  MessageFlags,
  ModalBuilder,
  StringSelectMenuBuilder,
  TextDisplayBuilder,
  TextInputBuilder,
  TextInputStyle,
} from "discord.js";
import { z } from "zod";
import { ensure } from "./domain.ts";
import type { Agent, Project, Run } from "./domain.ts";
import { safeText } from "./discord-commands.ts";
import type { CommandResult, RunReport } from "./discord-commands.ts";

export type DiscordCard =
  | { kind: "help" }
  | { kind: "agent"; agent: Agent; origin: string }
  | { kind: "agents"; agents: Agent[]; page: number; total: number }
  | {
      kind: "runs";
      runs: (Pick<Run, "id" | "state" | "createdAt"> & { agentName: string })[];
      page: number;
      total: number;
    }
  | { kind: "projects"; projects: Project[] }
  | { kind: "run"; run: Run; report?: RunReport };
const text = (value: string) => new TextDisplayBuilder().setContent(value);
const button = (
  label: string,
  action: string,
  style = ButtonStyle.Secondary,
  disabled = false,
) =>
  new ButtonBuilder()
    .setLabel(label)
    .setCustomId(`lux:${action}`)
    .setStyle(style)
    .setDisabled(disabled);
const link = (label: string, url: string) =>
  new ButtonBuilder().setLabel(label).setStyle(ButtonStyle.Link).setURL(url);
const row = (...buttons: ButtonBuilder[]) =>
  new ActionRowBuilder<ButtonBuilder>().addComponents(buttons);
const clean = (value: string, limit = 300) =>
  safeText(value)
    .replace(/([\\*_~|\[\]#])/g, "\\$1")
    .slice(0, limit);
export function finishedRun(run: Run) {
  return ["completed", "stopped", "failed"].includes(run.state);
}
export function renderDiscord(
  result: CommandResult,
  origin: string,
  receipt: string,
) {
  const card = new ContainerBuilder();
  const view = result.card;
  if (!view)
    card.addTextDisplayComponents(text(safeText(result.text).slice(0, 3300)));
  else if (view.kind === "help") {
    card.addTextDisplayComponents(
      text(
        "### Lux testing agents\nCreate an agent, check its scope, then start one run. I will post the results here.\nNew agents use GET/HEAD only, with a 5-minute limit and no schedule. Keep keys and passwords in Lux settings.",
      ),
    );
    card.addActionRowComponents(
      row(
        button("Create agent", "create", ButtonStyle.Primary),
        button("Select agent", "agents:0"),
        button("Runs", "runs:0"),
      ),
    );
    card.addActionRowComponents(
      row(
        button("Limits", "limits"),
        button("Command guide", "commands"),
        link("Lux settings", origin),
      ),
    );
  } else if (view.kind === "agent") {
    const a = view.agent;
    card.addTextDisplayComponents(
      text(
        `### ${clean(a.name, 150)}\n${clean(a.task, 650)}\n**Target:** ${clean(view.origin)}\n**Scope:** ${a.rules
          .slice(0, 5)
          .map(
            (r) =>
              `${r.methods.join("/")} ${clean(r.path, 100)} (${r.purpose})`,
          )
          .join(
            "; ",
          )}${a.rules.length > 5 ? "; more rules in Lux" : ""}\n**Limits:** ${a.maxMinutes} minutes · ${a.maxActions} actions · ${a.maxFindings} findings\n${a.intervalMinutes ? "This agent has a schedule. Manage it in Lux." : "Manual runs only. Creating or editing an agent does not start a run."}`,
      ),
    );
    card.addActionRowComponents(
      row(
        button("Start run", `start:${a.id}`, ButtonStyle.Primary),
        button("Check readiness", `preflight:${a.id}`),
        button("Edit", `edit:${a.id}`),
        link("Open in Lux", `${origin}/#agent/${a.id}`),
      ),
    );
  } else if (view.kind === "agents" || view.kind === "runs") {
    const agents = view.kind === "agents";
    const records = agents ? view.agents : view.runs;
    card.addTextDisplayComponents(
      text(
        `### ${agents ? "Your agents" : "Your runs"}\n${view.total ? `Select a record. Page ${view.page + 1} of ${Math.ceil(view.total / 25)}.` : "No records yet. Create an agent to begin."}`,
      ),
    );
    if (records.length) {
      const menu = new StringSelectMenuBuilder()
        .setCustomId(`lux:select-${view.kind}`)
        .setPlaceholder(agents ? "Choose an agent" : "Choose a run")
        .addOptions(
          records.map((r) => ({
            label: safeText("name" in r ? r.name : r.agentName).slice(0, 100),
            value: r.id,
            description:
              "name" in r
                ? `${r.maxMinutes} minutes · ${r.maxActions} actions`
                : `${r.state} · ${r.createdAt}`,
          })),
        );
      card.addActionRowComponents(
        new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu),
      );
      card.addActionRowComponents(
        row(
          button(
            "Previous",
            `${view.kind}:${view.page - 1}`,
            ButtonStyle.Secondary,
            view.page === 0,
          ),
          button(
            "Next",
            `${view.kind}:${view.page + 1}`,
            ButtonStyle.Secondary,
            (view.page + 1) * 25 >= view.total,
          ),
        ),
      );
    }
  } else if (view.kind === "projects") {
    card.addTextDisplayComponents(
      text(
        `### Your projects\n${
          view.projects.length
            ? view.projects
                .slice(0, 10)
                .map((p) => clean(p.origin))
                .join("\n")
            : "No projects yet."
        }${view.projects.length > 10 ? `\nShowing 10 of ${view.projects.length} projects. Open Manage projects for the full list.` : ""}`,
      ),
    );
    card.addActionRowComponents(row(link("Manage projects", origin)));
  } else {
    const { run, report } = view;
    const ended = finishedRun(run);
    const bugs = report?.findings.filter((f) => f.status === "confirmed") || [];
    card.addTextDisplayComponents(
      text(
        `### ${clean(run.snapshot?.agent.name || "Run", 150)}\n**${run.state.charAt(0).toUpperCase() + run.state.slice(1)}** · ${run.actions || 0}/${run.snapshot?.agent.maxActions ?? "—"} actions`,
      ),
    );
    if (report) {
      const { coverage, resources, worker } = report;
      card.addTextDisplayComponents(
        text(
          [
            run.fixCheck
              ? `**Fix check:** ${run.fixResult?.status === "fixed" ? "Fixed. Saved assertions passed." : run.fixResult?.status === "still_failing" ? "The recorded bug is still present." : "No final verdict yet."}`
              : bugs.length
                ? `**${bugs.length} confirmed bug${bugs.length === 1 ? "" : "s"}**`
                : "No confirmed bugs found in the recorded tests.",
            `${coverage.filter((c) => c.status === "passed").length} checks passed · ${coverage.filter((c) => c.status === "bug").length} bug · ${coverage.filter((c) => c.status === "blocked").length} blocked · ${coverage.filter((c) => c.status === "planned").length} untested`,
            `${report.findings.filter((f) => ["candidate", "unresolved"].includes(f.status)).length} findings still need verification.`,
            `**Cleanup:** ${resources.filter((r) => r.state !== "complete").length} resources outstanding · Worker ${worker?.state || "unknown"}`,
            ...(["stopped", "failed", "blocked"].includes(run.state)
              ? ["This run did not complete all planned tests."]
              : []),
            ...(run.stopReason
              ? [`Stop reason: ${clean(run.stopReason, 180)}`]
              : []),
            ...(run.error ? [`Error: ${clean(run.error, 180)}`] : []),
          ].join("\n"),
        ),
      );
    } else
      card.addTextDisplayComponents(
        text(
          result.runId
            ? "Run accepted. I will update this card and post the final results here."
            : "Control request processed. The run card will show the new state.",
        ),
      );
    const available =
      !report?.worker ||
      ["queued", "launching", "active"].includes(report.worker.state);
    if (!ended && available)
      card.addActionRowComponents(
        row(
          button(
            run.state === "paused" || run.state === "blocked"
              ? "Resume"
              : "Pause",
            `${run.state === "paused" || run.state === "blocked" ? "resume" : "pause"}:${run.id}`,
            ButtonStyle.Secondary,
            !["queued", "running", "verifying", "paused", "blocked"].includes(
              run.state,
            ),
          ),
          button(
            "Stop",
            `stop:${run.id}`,
            ButtonStyle.Danger,
            ["stopping", "cleaning"].includes(run.state),
          ),
          button(
            "Send instruction",
            `message:${run.id}`,
            ButtonStyle.Secondary,
            !!run.fixCheck || !["running", "verifying"].includes(run.state),
          ),
        ),
      );
    const actions = [link("View report", `${origin}/#run/${run.id}`)];
    if (ended)
      actions.push(
        button("Run again", `start:${run.agentId}`, ButtonStyle.Primary),
      );
    card.addActionRowComponents(row(...actions));
    for (const f of bugs.slice(0, 3)) {
      card.addSeparatorComponents((s) => s);
      card.addTextDisplayComponents(
        text(
          `**${clean(f.severity)} · ${clean(f.title, 130)}**\nExpected: ${clean(f.expected || "See report", 160)}\nActual: ${clean(f.actual || "See report", 160)}`,
        ),
      );
      card.addActionRowComponents(
        row(
          link("View evidence", `${origin}/#run/${run.id}`),
          button(
            "Verify fix",
            `verify-fix:${f.id}`,
            ButtonStyle.Secondary,
            !ended,
          ),
        ),
      );
    }
    if (bugs.length > 3)
      card.addTextDisplayComponents(
        text(
          `Showing 3 of ${bugs.length} bugs. Open the report for all findings.`,
        ),
      );
  }
  // The receipt lives in a native control, so history recovery does not depend on visible text.
  card.addActionRowComponents(
    row(
      button("Help", `receipt:${receipt}`),
      ...(view?.kind === "help"
        ? []
        : [button("Agents", "agents:0"), button("Create agent", "create")]),
    ),
  );
  return {
    flags: MessageFlags.IsComponentsV2,
    components: [card.toJSON()],
    allowed_mentions: { parse: [] as never[] },
  };
}
export function hasDiscordReceipt(
  message: {
    content?: string;
    nonce?: string | number;
    components?: unknown[];
  },
  receipt: string,
) {
  const contains = (value: unknown): boolean => {
    if (!value || typeof value !== "object") return false;
    const c = value as { custom_id?: string; components?: unknown[] };
    return (
      c.custom_id === `lux:receipt:${receipt}` || !!c.components?.some(contains)
    );
  };
  return (
    String(message.nonce) === receipt ||
    !!message.content?.endsWith(`\nReference: ${receipt}`) ||
    !!message.components?.some(contains)
  );
}
export function decodeDiscordResponse(value: string): CommandResult {
  // Pending messages from the previous bot version are plain text.
  try {
    const result = JSON.parse(value);
    if (typeof result?.text === "string") return result;
  } catch {
    /* Legacy response. */
  }
  return { text: value };
}
export function secretInput(value: string) {
  return /(?:sk-[A-Za-z0-9_-]{16,}|lux_[A-Za-z0-9_-]{43}|\b(?:password|api_key|token|secret)\s*[:=]\s*\S+)/i.test(
    value,
  );
}
export function componentCommand(customId: string, values: string[] = []) {
  const [prefix, action, target, ...rest] = customId.split(":");
  ensure(prefix === "lux" && !rest.length, "Invalid Lux control.");
  if (action === "receipt") return "help";
  if (["help", "commands", "limits"].includes(action || "")) {
    ensure(!target, "Invalid control.");
    return action!;
  }
  if (action === "agents" || action === "runs")
    return `${action} ${z.coerce.number().int().min(0).max(100000).parse(target)}`;
  if (action === "select-agents" || action === "select-runs") {
    ensure(!target && values.length === 1, "Choose one record.");
    return `${action === "select-agents" ? "agent" : "status"} ${z.uuid().parse(values[0])}`;
  }
  ensure(
    ["start", "preflight", "pause", "resume", "stop", "verify-fix"].includes(
      action || "",
    ),
    "Unknown Lux control.",
  );
  return `${action} ${z.uuid().parse(target)}`;
}
function field(
  id: string,
  label: string,
  value = "",
  max = 200,
  paragraph = false,
) {
  const input = new TextInputBuilder()
    .setCustomId(id)
    .setStyle(paragraph ? TextInputStyle.Paragraph : TextInputStyle.Short)
    .setRequired(true)
    .setMaxLength(max);
  if (value) input.setValue(value);
  return new LabelBuilder().setLabel(label).setTextInputComponent(input);
}
export function discordModal(
  action: "create" | "edit" | "message",
  target?: string,
  agent?: Agent,
) {
  if (action !== "create") z.uuid().parse(target);
  const modal = new ModalBuilder()
    .setCustomId(`lux:form-${action}${target ? `:${target}` : ""}`)
    .setTitle(
      action === "create"
        ? "Create agent"
        : action === "edit"
          ? "Edit agent"
          : "Send instruction",
    );
  if (action === "create")
    modal.addLabelComponents(
      field("url", "Target URL", "", 500),
      field("name", "Agent name"),
      field("task", "What should this agent test?", "", 4000, true),
    );
  else if (action === "message")
    modal.addLabelComponents(
      field("instruction", "Instruction for this run", "", 4000, true),
    );
  else {
    ensure(!!agent, "Agent is unavailable.");
    ensure(
      agent.task.length <= 4000,
      "This task is too long for a Discord form. Edit it in Lux.",
    );
    modal.addLabelComponents(
      field("name", "Agent name", agent.name),
      field("task", "Task", agent.task, 4000, true),
      field("minutes", "Maximum minutes (1–240)", String(agent.maxMinutes), 3),
      field("actions", "Maximum actions (5–1000)", String(agent.maxActions), 4),
      field(
        "findings",
        "Maximum findings (1–50)",
        String(agent.maxFindings),
        2,
      ),
    );
  }
  return modal;
}
export function modalCommand(customId: string, get: (id: string) => string) {
  const [prefix, action, target, ...rest] = customId.split(":");
  ensure(prefix === "lux" && !rest.length, "Invalid Lux form.");
  if (action === "form-create") {
    ensure(
      !target && !/[|]/.test(get("url") + get("name")),
      "The URL and name cannot contain |.",
    );
    return `create ${get("url")} | ${get("name")} | ${get("task")}`;
  }
  z.uuid().parse(target);
  if (action === "form-message")
    return `message ${target} ${get("instruction")}`;
  ensure(action === "form-edit", "Unknown Lux form.");
  const number = (id: string, min: number, max: number) =>
    z.coerce.number().int().min(min).max(max).parse(get(id));
  return `configure ${target} ${JSON.stringify({ name: get("name"), task: get("task"), maxMinutes: number("minutes", 1, 240), maxActions: number("actions", 5, 1000), maxFindings: number("findings", 1, 50) })}`;
}
