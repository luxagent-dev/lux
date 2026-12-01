import { discordReceiptId } from "./discord-receipts.ts";
import { discordFindingCopy } from "./discord-finding-presentation.ts";
import { discordRunOutcome, discordRunFailure } from "./discord-run-outcome.ts";
import { runFinished } from "./run-transitions.ts";
import {
  scheduleFrequency,
  scheduleReviewZone,
} from "./discord-schedule-review.ts";
import type { DiscordScheduleReview } from "./discord-schedule-review.ts";
import { scheduledRunLimit } from "./schedule-limits.ts";
import type { FixReview } from "./fix-check.ts";
import {
  discordActivityReceipt,
  discordFindingReceipt,
  recordedRunActivity,
  discordThreadChannel,
} from "./discord-run-activity.ts";
import {
  COST_LIMIT_LABEL,
  COST_LIMIT_NOTICE,
  runDuration,
} from "./run-cost-copy.ts";
import {
  DISCORD_RUN_PAGE_SIZE,
  runSearchPageCommand,
  runSearchSchema,
} from "./discord-run-list.ts";
import type { RunSearch } from "./discord-run-list.ts";
import { MAX_RUN_MINUTES } from "./run-limits.ts";
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ContainerBuilder,
  SectionBuilder,
  SeparatorBuilder,
  MessageFlags,
  ModalBuilder,
  StringSelectMenuBuilder,
  TextDisplayBuilder,
} from "discord.js";
import { z } from "zod";
import {
  createAgentModal,
  agentForm,
  discordField,
  settingsSections,
  DISCORD_RULE_PAGE_SIZE,
  selectedSettingsSection,
} from "./discord-forms.ts";
import { ensure } from "./domain.ts";
import type { Agent, Project, Run, Activity, Finding } from "./domain.ts";
import { safeText } from "./discord-text.ts";
import type {
  BillingKey,
  CommandResult,
  RunReport,
} from "./discord-commands.ts";
import {
  DEFAULT_MODEL,
  MODEL_IDS,
  MODELS,
  PROVIDERS,
  modelProvider,
} from "./models.ts";
import type { ProviderId } from "./models.ts";
import {
  discordModelSelectionSchema,
  selectModelProvider,
} from "./discord-model-selection.ts";
import type { DiscordModelSelection } from "./discord-model-selection.ts";
import type { ChatAgent } from "./chat-run.ts";
import { chatAgentHasLimits, executionSummary } from "./chat-preview.ts";

export type DiscordCard =
  | {
      kind: "activity";
      run: Run;
      events: Activity[];
      page: number;
      total: number;
    }
  | {
      kind: "chat-preview";
      agent: ChatAgent;
      messageId: string;
      editable?: boolean;
      chooseAnother?: boolean;
    }
  | {
      kind: "chat-choices";
      agents: ChatAgent[];
      messageId: string;
      more: boolean;
    }
  | { kind: "schedule-review"; review: DiscordScheduleReview }
  | { kind: "fix-review"; review: FixReview }
  | { kind: "notice" }
  | { kind: "help" }
  | { kind: "home"; status?: string }
  | { kind: "default-model"; model: string }
  | { kind: "default-model-draft"; selection: DiscordModelSelection }
  | { kind: "keys"; keys: BillingKey[] }
  | {
      kind: "settings";
      agent: Agent;
      project: Project;
      section: "menu" | "rules" | "tools";
      page: number;
    }
  | { kind: "agent"; agent: Agent; origin: string }
  | { kind: "agents"; agents: Agent[]; page: number; total: number }
  | {
      kind: "runs";
      query?: RunSearch;
      queryId?: string;
      runs: (Pick<Run, "id" | "state" | "createdAt"> & { agentName: string })[];
      page: number;
      total: number;
    }
  | {
      kind: "findings";
      run: Run;
      finding?: Finding;
      page: number;
      total: number;
      mention?: string;
    }
  | { kind: "projects"; projects: Project[] }
  | { kind: "run"; run: Run; report?: RunReport; mention?: string };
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
const providerIds = Object.keys(PROVIDERS) as ProviderId[];
const keyAlias = z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/);
const menu = (
  id: string,
  placeholder: string,
  options: {
    label: string;
    value: string;
    description?: string;
    default?: boolean;
  }[],
) =>
  new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
    new StringSelectMenuBuilder()
      .setCustomId(`lux:${id}`)
      .setPlaceholder(placeholder)
      .addOptions(options.slice(0, 25)),
  );
// The main tasks, then account settings. Shared by /lux home and help.
function homeControls(card: ContainerBuilder, origin: string) {
  card.addActionRowComponents(
    row(
      button("Run an agent", "agents-latest", ButtonStyle.Primary),
      button("Create agent", "create", ButtonStyle.Primary),
      button("Review fixes", "feed"),
      button("Runs", "runs:0"),
    ),
  );
  card.addTextDisplayComponents(text("**Account**"));
  card.addActionRowComponents(
    row(
      button("Default model", "account-model"),
      button("Billing keys", "account-keys"),
      button("Limits", "account-limits"),
      link("Lux settings", origin),
    ),
  );
}
const clean = (value: string, limit = 300) =>
  safeText(value)
    .replace(/([\\*_~|[\]#])/g, "\\$1")
    .slice(0, limit);
export function finishedRun(run: Run) {
  return runFinished(run);
}
export function discordMessageResponse(
  result: CommandResult,
  origin: string,
  receipt: string,
) {
  return {
    ...renderDiscord(result, origin, receipt),
    flags: MessageFlags.IsComponentsV2 as const,
    allowedMentions: { parse: [], repliedUser: false },
  };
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
  else if (view.kind === "notice")
    card.addTextDisplayComponents(text(safeText(result.text)));
  else if (view.kind === "schedule-review") {
    const r = view.review,
      a = r.agent,
      limit = scheduledRunLimit(a);
    card.addTextDisplayComponents(
      text(
        `### Review schedule\n${clean(a.name, 150)}\n${clean(r.target, 250)}\n**${clean(scheduleFrequency(a), 150)}** · ${clean(scheduleReviewZone(a))}${a.cronExpression ? `\nCron: ${clean(a.cronExpression, 150)}` : ""}`,
      ),
    );
    card.addTextDisplayComponents(
      text(
        [
          ...(r.wasEnabled
            ? ["Current schedule stays active until you save."]
            : []),
          `${runDuration(a.maxMinutes)} per run · ${COST_LIMIT_LABEL}: ${a.maxCostCents ? `$${(a.maxCostCents / 100).toFixed(2)}` : "Not configured"}\n${COST_LIMIT_NOTICE}`,
          ...(limit ? [`At most ${limit} total scheduled runs.`] : []),
          `${a.scheduleWindow.maxRunsPerMonth} runs per month.`,
          ...(!a.cronExpression
            ? [
                `Window: ${a.scheduleWindow.days.map((day) => ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][day]).join(", ")} ${a.scheduleWindow.start}–${a.scheduleWindow.end} UTC.`,
              ]
            : []),
          ...(a.scheduleStartAt
            ? [
                `Starts <t:${Math.floor(Date.parse(a.scheduleStartAt) / 1000)}:F>.`,
              ]
            : []),
          ...(a.scheduleEndAt
            ? [`Ends <t:${Math.floor(Date.parse(a.scheduleEndAt) / 1000)}:F>.`]
            : !limit
              ? ["Runs until disabled."]
              : []),
          ...(a.maxScheduledMinutes
            ? [`Schedule time capacity: ${a.maxScheduledMinutes} min.`]
            : []),
          ...(a.maxScheduledCostCents
            ? [
                `Schedule projected cost capacity: $${(a.maxScheduledCostCents / 100).toFixed(2)}.`,
              ]
            : []),
          ...(a.stopOnFinding ? ["Stops after a finding."] : []),
          `**Next runs**\n${r.nextRuns.map((time) => `<t:${Math.floor(time / 1000)}:F>`).join("\n")}`,
        ].join("\n"),
      ),
    );
    card.addActionRowComponents(
      row(
        button(
          r.wasEnabled ? "Save schedule" : "Enable schedule",
          `confirm-schedule:${r.reviewId}:${r.base}.${r.revision}`,
          ButtonStyle.Primary,
          !a.maxCostCents,
        ),
        button("Cancel", `cancel-schedule:${a.id}`),
      ),
    );
  } else if (view.kind === "fix-review") {
    const r = view.review;
    card.addTextDisplayComponents(
      text(
        `### Verify fix\n${clean(r.name, 150)}\n${clean(r.target, 300)}\n${runDuration(r.maxMinutes)} · ${COST_LIMIT_LABEL}: ${r.maxCostCents ? `$${(r.maxCostCents / 100).toFixed(2)}` : "Not configured"}\n${COST_LIMIT_NOTICE}\nThe native agent checks the saved steps and expected result.`,
      ),
    );
    card.addActionRowComponents(
      row(
        button(
          "Start verification",
          `confirm-fix:${r.findingId}:${r.revision}`,
          ButtonStyle.Primary,
          !r.maxCostCents,
        ),
        button("Cancel", `cancel-fix:${r.findingId}`),
      ),
    );
  } else if (view.kind === "chat-preview") {
    const agent = view.agent;
    const ready = chatAgentHasLimits(agent);
    const target = new URL(agent.target);
    const destination = target.href.replace(
      /[()[\]]/g,
      (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
    );
    const label = clean(
      agent.target.replace(/^https?:\/\//, "").replace(/\/$/, ""),
      500,
    );
    card.addTextDisplayComponents(
      text(`### ${clean(agent.name, 150)}`),
      text(clean(agent.task, 1800)),
      text(clean(executionSummary(agent), 200)),
    );
    if (ready) {
      const duration = runDuration(agent.maxMinutes);
      card.addTextDisplayComponents(
        text(
          `[${label}](${destination})\n${duration} · **${COST_LIMIT_LABEL}:** $${(agent.maxCostCents / 100).toFixed(2)}\n${COST_LIMIT_NOTICE}`,
        ),
      );
    } else {
      card.addTextDisplayComponents(
        text(`[${label}](${destination})\nSet run limits in Lux to start.`),
      );
    }
    card.addActionRowComponents(
      row(
        ...(ready
          ? [
              button(
                "Start run",
                `chat-start:${view.messageId}:${agent.id}:${agent.revision}`,
                ButtonStyle.Primary,
              ),
            ]
          : []),
        ...(view.editable && !view.chooseAnother
          ? [button("Advanced settings", `settings:${agent.id}:${receipt}`)]
          : []),
        // A contextual control carries the delivery receipt without a separate Help row.
        ...(view.chooseAnother
          ? [button("Choose another", `choose-agent:${receipt}`)]
          : view.editable
            ? []
            : [button("Cancel", `chat-cancel:${view.messageId}:${receipt}`)]),
      ),
    );
  } else if (view.kind === "chat-choices") {
    card.addTextDisplayComponents(
      text(
        view.more
          ? "Choose an agent. Showing the first 25."
          : "Choose an agent",
      ),
    );
    card.addActionRowComponents(
      new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId(`lux:chat-select:${view.messageId}`)
          .setPlaceholder("Choose an agent")
          .addOptions(
            view.agents.map((agent) => ({
              label: agent.name.slice(0, 100),
              value: agent.id,
            })),
          ),
      ),
    );
  } else if (view.kind === "help") {
    card.addTextDisplayComponents(
      text(`### Lux\n${safeText(result.text || "Choose an action.")}`),
    );
    homeControls(card, origin);
  } else if (view.kind === "home") {
    card.addTextDisplayComponents(
      text(`### Lux${view.status ? `\n${safeText(view.status)}` : ""}`),
    );
    homeControls(card, origin);
  } else if (
    view.kind === "default-model" ||
    view.kind === "default-model-draft"
  ) {
    const selection =
      view.kind === "default-model-draft"
        ? view.selection
        : discordModelSelectionSchema.parse({
            state: "selected",
            model: view.model,
          });
    const current =
      selection.state === "selected" ? selection.model : undefined;
    const provider =
      selection.state === "needs-model"
        ? selection.provider
        : modelProvider(selection.model);
    card.addTextDisplayComponents(
      text("### Default model\nFor new agents."),
      text("**Provider**"),
    );
    card.addActionRowComponents(
      menu(
        `model-provider:${current || "none"}`,
        "Choose a provider",
        providerIds.map((id) => ({
          label: PROVIDERS[id],
          value: id,
          default: id === provider,
        })),
      ),
    );
    card.addTextDisplayComponents(text("**Model**"));
    card.addActionRowComponents(
      menu(
        `model-choice:${provider}`,
        "Choose a model",
        MODEL_IDS.filter((id) => modelProvider(id) === provider).map((id) => ({
          label: MODELS[id].name,
          value: id,
          default: id === current,
        })),
      ),
    );
    card.addActionRowComponents(
      row(
        button(
          "Save changes",
          `model-save:${current || "none"}`,
          ButtonStyle.Primary,
          !current,
        ),
      ),
    );
    card.addSeparatorComponents(new SeparatorBuilder());
    card.addActionRowComponents(
      row(
        button(
          `Use ${MODELS[DEFAULT_MODEL].name} (Lux default)`,
          "default-model-reset",
        ),
      ),
    );
  } else if (view.kind === "keys") {
    card.addTextDisplayComponents(
      text(
        view.keys.length
          ? "### Billing keys\nRuns use each provider's default key unless an agent picks another one."
          : "### Billing keys\nNo billing keys saved. Add one in Lux settings.",
      ),
    );
    for (const provider of providerIds) {
      const keys = view.keys.filter((key) => key.provider === provider);
      if (keys.length)
        card.addActionRowComponents(
          menu(
            `default-key:${provider}`,
            `${PROVIDERS[provider]} default key`,
            keys.map((key) => ({
              label: safeText(key.name).slice(0, 100) || key.id,
              value: key.id,
              description: key.id,
              ...(key.isDefault ? { default: true } : {}),
            })),
          ),
        );
    }
    card.addActionRowComponents(row(link("Lux settings", origin)));
  } else if (view.kind === "settings") {
    const { agent: a, project, section, page } = view;
    card.addTextDisplayComponents(
      text(
        `### Edit ${clean(a.name, 150)}\nTarget: ${clean(project.origin)}\nChanges apply to future runs. Stop an active run before editing.`,
      ),
    );
    if (section === "menu") {
      card.addActionRowComponents(
        new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
          new StringSelectMenuBuilder()
            .setCustomId(`lux:select-settings:${a.id}`)
            .setPlaceholder("Choose a section")
            .addOptions(settingsSections.map((section) => ({ ...section }))),
        ),
      );
      card.addActionRowComponents(
        row(
          button("Check readiness", `preflight:${a.id}`),
          link("Project settings", origin),
        ),
      );
    } else if (section === "rules") {
      const records = a.rules.slice(
        page * DISCORD_RULE_PAGE_SIZE,
        (page + 1) * DISCORD_RULE_PAGE_SIZE,
      );
      card.addTextDisplayComponents(
        text(
          `### Scope rules${a.rules.length > DISCORD_RULE_PAGE_SIZE ? `\n${page + 1} of ${Math.ceil(a.rules.length / DISCORD_RULE_PAGE_SIZE)}` : ""}`,
        ),
      );
      for (const [index, rule] of records.entries()) {
        card.addSectionComponents(
          new SectionBuilder()
            .addTextDisplayComponents(
              text(
                `**${clean(rule.path, 160)}**\n${rule.methods.join(", ")} · ${rule.purpose === "test" ? "Test" : "Support only"}\n${rule.effect === "session" ? "Session changes" : "Resource changes"}${a.requireCleanup && rule.effect === "resource" ? "; cleanup registration required" : ""}`,
              ),
            )
            .setButtonAccessory(
              button(
                "Edit rule",
                `rule:${a.id}:${page * DISCORD_RULE_PAGE_SIZE + index}`,
              ),
            ),
        );
      }
      card.addActionRowComponents(
        row(
          button(
            "Add rule",
            `rule:${a.id}:${a.rules.length}`,
            ButtonStyle.Primary,
            a.rules.length >= 100,
          ),
          button("Guardrails", `guardrails:${a.id}`),
          ...(a.rules.length > DISCORD_RULE_PAGE_SIZE
            ? [
                button(
                  "Previous",
                  `rules:${a.id}:${page - 1}`,
                  ButtonStyle.Secondary,
                  page === 0,
                ),
                button(
                  "Next",
                  `rules:${a.id}:${page + 1}`,
                  ButtonStyle.Secondary,
                  (page + 1) * DISCORD_RULE_PAGE_SIZE >= a.rules.length,
                ),
              ]
            : []),
        ),
      );
    } else {
      const tools = project.mcps.flatMap((c) =>
        c.tools.map((t) => `${c.name}/${t}`),
      );
      card.addTextDisplayComponents(
        text(
          `### Available MCP tools\n${
            tools.length
              ? tools
                  .slice(page * 5, (page + 1) * 5)
                  .map((t) => clean(t, 610))
                  .join("\n")
              : "No tools connected."
          }${tools.length > 5 ? `\n${page + 1} of ${Math.ceil(tools.length / 5)}` : ""}`,
        ),
      );
      card.addActionRowComponents(
        row(
          button("Edit permissions", `tools:${a.id}`),
          ...(tools.length > 5
            ? [
                button(
                  "Previous",
                  `tool-list:${a.id}:${page - 1}`,
                  ButtonStyle.Secondary,
                  page === 0,
                ),
                button(
                  "Next",
                  `tool-list:${a.id}:${page + 1}`,
                  ButtonStyle.Secondary,
                  (page + 1) * 5 >= tools.length,
                ),
              ]
            : []),
        ),
      );
    }
    card.addActionRowComponents(
      row(
        button("All settings", `settings:${a.id}`),
        button("View agent", `agent:${a.id}`),
      ),
    );
  } else if (view.kind === "agent") {
    const a = view.agent;
    card.addTextDisplayComponents(
      text(
        `### ${clean(a.name, 150)}\n${clean(view.origin)}\n${clean(a.task, 650)}\n**Time limit:** ${runDuration(a.maxMinutes)}\n**${COST_LIMIT_LABEL}:** $${(a.maxCostCents / 100).toFixed(2)}\n${COST_LIMIT_NOTICE}${
          a.mode !== "vanilla" && a.rules.length
            ? `\n**Scope:** ${a.rules
                .slice(0, 5)
                .map((r) => `${r.methods.join("/")} ${clean(r.path, 100)}`)
                .join("; ")}`
            : ""
        }`,
      ),
    );
    card.addActionRowComponents(
      row(
        button("Start run", `start:${a.id}`, ButtonStyle.Primary),
        button("Advanced settings", `settings:${a.id}`),
        link("Open in Lux", `${origin}/#agent/${a.id}`),
      ),
    );
  } else if (view.kind === "runs") {
    card.addTextDisplayComponents(
      text(
        `### Recent runs${view.total > DISCORD_RUN_PAGE_SIZE ? `\n${view.page * DISCORD_RUN_PAGE_SIZE + 1}–${Math.min(view.total, (view.page + 1) * DISCORD_RUN_PAGE_SIZE)} of ${view.total}` : ""}`,
      ),
    );
    if (view.query?.query)
      card.addTextDisplayComponents(
        text(`Matching: ${clean(view.query.query, 200)}`),
      );
    if (view.query?.date)
      card.addTextDisplayComponents(
        text(
          `Started on ${view.query.date} · ${clean(view.query.timeZone, 100)}`,
        ),
      );
    if (!view.runs.length)
      card.addTextDisplayComponents(
        text(view.query ? "No matching runs." : "No runs yet."),
      );
    for (const run of view.runs) {
      const time = Date.parse(run.createdAt);
      card.addSectionComponents(
        new SectionBuilder()
          .addTextDisplayComponents(
            text(
              `**${clean(run.agentName, 200)}**\n${clean(run.state)} · ${Number.isFinite(time) ? `<t:${Math.floor(time / 1000)}:f>` : "Start time unavailable"}`,
            ),
          )
          .setButtonAccessory(button("Open run", `status:${run.id}`)),
      );
    }
    const pageAction = (page: number) =>
      view.queryId ? `runs-query:${view.queryId}:${page}` : `runs:${page}`;
    card.addActionRowComponents(
      row(
        ...(view.total > DISCORD_RUN_PAGE_SIZE
          ? [
              button(
                "Newer",
                pageAction(view.page - 1),
                ButtonStyle.Secondary,
                view.page === 0,
              ),
              button(
                "Older",
                pageAction(view.page + 1),
                ButtonStyle.Secondary,
                (view.page + 1) * DISCORD_RUN_PAGE_SIZE >= view.total,
              ),
            ]
          : []),
        button("Find a run", "find-runs"),
        ...(view.query ? [button("Clear filters", "runs:0")] : []),
      ),
    );
  } else if (view.kind === "agents") {
    const records = view.agents;
    card.addTextDisplayComponents(
      text(
        `### Agents${view.total > 25 ? `\n${view.page + 1} of ${Math.ceil(view.total / 25)}` : view.total ? "" : "\nNo agents yet."}`,
      ),
    );
    if (records.length) {
      const menu = new StringSelectMenuBuilder()
        .setCustomId(`lux:select-${view.kind}`)
        .setPlaceholder("Choose an agent")
        .addOptions(
          records.map((r) => ({
            label: safeText(r.name).slice(0, 100),
            value: r.id,
            description:
              r.mode === "vanilla"
                ? `$${(r.maxCostCents / 100).toFixed(2)} projected cost limit`
                : `${r.maxMinutes} minutes · ${r.maxActions} actions`,
          })),
        );
      card.addActionRowComponents(
        new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu),
      );
      if (view.total > 25)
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
  } else if (view.kind === "findings") {
    const finding = view.finding;
    card.addTextDisplayComponents(
      text(
        `${view.mention ? `<@${view.mention}>\n` : ""}${view.run.state.charAt(0).toUpperCase() + view.run.state.slice(1)} · ${clean(view.run.snapshot.agent.name, 150)}${view.total ? ` · ${view.page + 1} of ${view.total}` : ""}`,
      ),
    );
    if (finding) {
      card.addTextDisplayComponents(
        text(
          `### ${clean(finding.title, 200)}\n${clean(finding.severity)} · ${finding.status === "confirmed" ? "Confirmed bug" : finding.status === "duplicate" ? "Recurrence" : "Suggested fix"}`,
        ),
      );
      card.addTextDisplayComponents(
        text(
          [
            ...(finding.impact ? [clean(finding.impact, 400)] : []),
            `**Reproduce**\n${discordFindingCopy(finding.steps || "See the saved report for reproduction.", 800)}`,
            `**Actual**\n${discordFindingCopy(finding.actual || "See report", 350)}`,
            `**Expected**\n${discordFindingCopy(finding.expected || "See report", 350)}`,
            ...(finding.suggestedFix
              ? [
                  `**Suggested fix**\n${discordFindingCopy(finding.suggestedFix, 500)}`,
                ]
              : []),
          ].join("\n\n"),
        ),
      );
      card.addActionRowComponents(
        row(
          link(
            "View evidence",
            `${origin}/#finding/${finding.duplicateOf || finding.id}`,
          ),
          button(
            "Verify fix",
            `verify-fix:${finding.duplicateOf || finding.id}`,
            ButtonStyle.Secondary,
            !finishedRun(view.run) ||
              !(
                finding.status === "confirmed" ||
                (finding.status === "suspected" &&
                  view.run.snapshot.agent.mode === "vanilla")
              ),
          ),
        ),
      );
    } else card.addTextDisplayComponents(text("No actionable findings saved."));
    if (view.total > 1)
      card.addActionRowComponents(
        row(
          button(
            "Previous finding",
            `findings:${view.run.id}:${Math.max(0, view.page - 1)}`,
            ButtonStyle.Secondary,
            view.page === 0,
          ),
          button(
            "Next finding",
            `findings:${view.run.id}:${view.page + 1}`,
            ButtonStyle.Secondary,
            view.page + 1 >= view.total,
          ),
        ),
      );
    card.addActionRowComponents(
      row(link("View report", `${origin}/#run/${view.run.id}`)),
    );
  } else if (view.kind === "activity") {
    card.addTextDisplayComponents(
      text(
        `### ${clean(view.run.snapshot.agent.name, 150)} activity${view.total > 8 ? `\n${view.page + 1} of ${Math.ceil(view.total / 8)}` : ""}`,
      ),
    );
    card.addTextDisplayComponents(
      text(
        view.events.length
          ? view.events
              .map(
                (event) =>
                  `${Number.isFinite(Date.parse(event.createdAt)) ? `<t:${Math.floor(Date.parse(event.createdAt) / 1000)}:t>` : "Time unavailable"} · ${clean(event.message, 240)}`,
              )
              .join("\n")
          : finishedRun(view.run)
            ? "No activity was recorded."
            : "No recorded activity yet.",
      ),
    );
    if (view.total > 8)
      card.addActionRowComponents(
        row(
          button(
            "Newer",
            `activity:${view.run.id}:${view.page - 1}`,
            ButtonStyle.Secondary,
            view.page === 0,
          ),
          button(
            "Older",
            `activity:${view.run.id}:${view.page + 1}`,
            ButtonStyle.Secondary,
            (view.page + 1) * 8 >= view.total,
          ),
        ),
      );
    card.addActionRowComponents(
      row(link("View report", `${origin}/#run/${view.run.id}`)),
    );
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
    const suspected =
      report?.findings.filter((f) => f.status === "suspected") || [];
    card.addTextDisplayComponents(
      text(
        `${view.mention ? `<@${view.mention}>\n` : ""}### ${clean(run.snapshot?.agent.name || "Run", 150)}\n**${run.fixCheck || run.nativeCheck ? run.state.charAt(0).toUpperCase() + run.state.slice(1) : discordRunOutcome(run, report?.findings)}**${!ended || run.snapshot.agent.mode === "vanilla" ? "" : ` · ${run.actions || 0}/${run.continuation?.actionLimit ?? run.snapshot?.agent.maxActions ?? "—"} actions`}`,
      ),
    );
    const compactComplete =
      run.state === "completed" &&
      !run.fixCheck &&
      !run.nativeCheck &&
      !!report;
    const failure = run.state === "failed" && !run.fixCheck;
    const verification = !!(run.fixCheck || run.nativeCheck);
    if (verification) {
      const verdict =
        run.state === "completed" && !run.uncertainWrite
          ? run.fixResult?.status
          : undefined;
      card.addTextDisplayComponents(
        text(
          ended
            ? verdict === "fixed"
              ? "**Fixed**\nThe saved expectation passed."
              : verdict === "still_failing"
                ? "**Still failing**\nThe recorded bug is still present."
                : "**Inconclusive**\nThe saved procedure did not produce a verified verdict."
            : "Checking the saved steps with the native agent.",
        ),
      );
      if (run.error || run.stopReason)
        card.addTextDisplayComponents(
          text(clean(run.error || run.stopReason!, 500)),
        );
      card.addActionRowComponents(
        row(
          link(
            "Original finding",
            `${origin}/#finding/${(run.nativeCheck || run.fixCheck)!.findingId}`,
          ),
        ),
      );
    } else if (failure) {
      card.addTextDisplayComponents(text(clean(discordRunFailure(run), 700)));
      const saved = report?.findings.length;
      const outstanding = report?.resources.filter(
        (r) => r.state !== "complete",
      ).length;
      if (saved !== undefined)
        card.addTextDisplayComponents(
          text(
            [
              ...(report?.events && !recordedRunActivity(report.events).length
                ? ["No activity was recorded."]
                : []),
              saved
                ? `${saved} saved ${saved === 1 ? "finding" : "findings"}.`
                : "No findings were saved.",
              ...(outstanding ? [`${outstanding} resources outstanding.`] : []),
            ].join("\n"),
          ),
        );
      card.addActionRowComponents(
        row(
          button("Review retry", `agent:${run.agentId}`, ButtonStyle.Primary),
          ...(saved ? [button("Open findings", `findings:${run.id}:0`)] : []),
          link("View report", `${origin}/#run/${run.id}`),
        ),
      );
    } else if (run.state === "blocked") {
      card.addTextDisplayComponents(
        text(
          `**${clean(run.error || run.stopReason || "The run needs attention.", 700)}**`,
        ),
      );
      const canReplay = run.snapshot.agent.mode !== "vanilla" || !!run.fixCheck;
      const resumable =
        canReplay &&
        !!report?.worker &&
        ["queued", "launching", "active"].includes(report.worker.state);
      const closable = canReplay && report?.worker?.state === "retired";
      card.addTextDisplayComponents(
        text(
          resumable
            ? "Review access and the blocker before resuming."
            : "Review the run and cleanup before starting again.",
        ),
      );
      card.addActionRowComponents(
        row(
          link("Update access", `${origin}/#agent/${run.agentId}`),
          ...(resumable
            ? [button("Resume", `resume:${run.id}`, ButtonStyle.Primary)]
            : []),
          ...(closable
            ? [button("Close run", `close:${run.id}`, ButtonStyle.Danger)]
            : []),
        ),
      );
      if (closable)
        card.addTextDisplayComponents(text("Closing does not verify cleanup."));
    } else if (compactComplete) {
      const actionable = report!.findings.filter(
        (f) =>
          f.status === "suspected" &&
          f.impact &&
          f.suggestedFix &&
          f.evidenceIds?.length,
      );
      const untested = report!.coverage.filter(
        (c) => c.status === "planned",
      ).length;
      const outstanding = report!.resources.filter(
        (r) => r.state !== "complete",
      ).length;
      const resultContext = [
        bugs.length
          ? `${bugs.length} confirmed ${bugs.length === 1 ? "bug" : "bugs"}.`
          : actionable.length
            ? `${actionable.length} suggested ${actionable.length === 1 ? "fix" : "fixes"}.`
            : "",
        ...(untested ? [`${untested} untested.`] : []),
        ...(outstanding ? [`${outstanding} resources outstanding.`] : []),
        ...(run.stopReason && run.stopReason !== "Agent finished task"
          ? [clean(run.stopReason, 180)]
          : []),
      ]
        .filter(Boolean)
        .join("\n");
      if (resultContext) card.addTextDisplayComponents(text(resultContext));
    } else if (run.state === "queued") {
      card.addTextDisplayComponents(text("Waiting to start."));
    } else if (!ended && report) {
      const events = recordedRunActivity(report.events).slice(0, 3);
      const history = new SectionBuilder().addTextDisplayComponents(
        text(
          `**Recent activity**\n${events.length ? events.map((event) => `${Number.isFinite(Date.parse(event.createdAt)) ? `<t:${Math.floor(Date.parse(event.createdAt) / 1000)}:t>` : "Time unavailable"} · ${clean(event.message, 180)}`).join("\n") : "No recorded activity yet."}`,
        ),
      );
      if (discordThreadChannel(report.threadUrl))
        history.setButtonAccessory(link("Open activity", report.threadUrl!));
      else
        history.setButtonAccessory(
          link("View report", `${origin}/#run/${run.id}`),
        );
      card.addSectionComponents(history);
      const started = Date.parse(run.createdAt);
      card.addTextDisplayComponents(
        text(
          `${Number.isFinite(started) ? `Started <t:${Math.floor(started / 1000)}:R> · ` : ""}${report.cost && !report.cost.meteringUnknown && Number.isFinite(report.cost.totalEstimatedMicros) ? `$${(report.cost.totalEstimatedMicros / 1000000).toFixed(2)} estimated` : "Cost unavailable"}`,
        ),
      );
    } else if (run.snapshot.agent.mode === "vanilla") {
      card.addTextDisplayComponents(
        text(
          run.vanillaResult
            ? clean(run.vanillaResult, 3000)
            : run.stopReason
              ? `Stop reason: ${clean(run.stopReason, 180)}`
              : "The agent is working on the assignment.",
        ),
      );
    } else if (report) {
      const { coverage, resources, worker } = report;
      card.addTextDisplayComponents(
        text(
          [
            run.fixCheck || run.nativeCheck
              ? `**Fix check:** ${run.fixResult?.status === "fixed" ? "Fixed. The saved expectation passed." : run.fixResult?.status === "still_failing" ? "The recorded bug is still present." : "No final verdict yet."}`
              : bugs.length
                ? `**${bugs.length} confirmed bug${bugs.length === 1 ? "" : "s"}**`
                : suspected.length
                  ? `**${suspected.length} suspected issue${suspected.length === 1 ? "" : "s"}**\n${suspected
                      .slice(0, 5)
                      .map((f) => clean(f.title, 150))
                      .join("\n")}`
                  : "No issues found in this run",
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
    if (!ended && available && run.state !== "blocked")
      card.addActionRowComponents(
        row(
          ...(run.snapshot.agent.mode === "vanilla"
            ? []
            : [
                button(
                  run.state === "paused" ? "Resume" : "Pause",
                  `${run.state === "paused" ? "resume" : "pause"}:${run.id}`,
                  ButtonStyle.Secondary,
                  ![
                    "queued",
                    "running",
                    "verifying",
                    "paused",
                    "blocked",
                  ].includes(run.state),
                ),
              ]),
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
            !!(run.fixCheck || run.nativeCheck) ||
              !["running", "verifying"].includes(run.state),
          ),
        ),
      );
    const actions = [
      button("Refresh", `status:${run.id}`),
      compactComplete && discordThreadChannel(report?.threadUrl)
        ? link("Open run thread", report!.threadUrl!)
        : link("View report", `${origin}/#run/${run.id}`),
    ];
    if (ended && !failure && !verification)
      actions.push(
        button("Run again", `start:${run.agentId}`, ButtonStyle.Primary),
      );
    if (!failure || verification) card.addActionRowComponents(row(...actions));
    for (const f of (ended && !compactComplete && !failure && !verification
      ? bugs
      : []
    ).slice(0, 3)) {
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
    if (!compactComplete && !failure && !verification && bugs.length > 3)
      card.addTextDisplayComponents(
        text(
          `Showing 3 of ${bugs.length} bugs. Open the report for all findings.`,
        ),
      );
  }
  // Native component IDs preserve result receipts without an extra Help button.
  if (
    [
      "run",
      "findings",
      "home",
      "default-model",
      "default-model-draft",
      "keys",
    ].includes(view?.kind || "")
  )
    card.setId(discordReceiptId(receipt));
  else if (view?.kind !== "chat-preview")
    card.addActionRowComponents(
      row(
        button(
          "Help",
          `receipt:${receipt}${view?.kind === "activity" ? `:${discordActivityReceipt(view.run.id)}` : view?.kind === "findings" ? `:${discordFindingReceipt(view.run.id)}` : ""}`,
        ),
        ...(view?.kind === "help" ||
        view?.kind === "chat-choices" ||
        view?.kind === "settings" ||
        view?.kind === "run" ||
        view?.kind === "fix-review" ||
        view?.kind === "schedule-review" ||
        view?.kind === "notice" ||
        view?.kind === "activity" ||
        view?.kind === "findings"
          ? []
          : [
              button("Agents", "agents-latest"),
              button("Create agent", "create"),
            ]),
      ),
    );
  const component = card.toJSON();
  if (
    view?.kind === "findings" &&
    component.components[0] &&
    component.id !== discordReceiptId(discordFindingReceipt(view.run.id))
  )
    component.components[0].id = discordReceiptId(
      discordFindingReceipt(view.run.id),
    );
  return {
    flags: MessageFlags.IsComponentsV2,
    components: [component],
    allowed_mentions: { parse: [] as never[] },
  };
}
export { discordReceiptId, hasDiscordReceipt } from "./discord-receipts.ts";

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
export { secretInput } from "./chat-secret-input.ts";
export function componentCommand(
  customId: string,
  values: string[] = [],
  savedCommand?: (id: string) => string | undefined,
) {
  const [prefix, action, target, ...rest] = customId.split(":");
  if (prefix === "lux" && action === "confirm-schedule") {
    ensure(rest.length === 1, "Invalid schedule confirmation.");
    const [base, revision, ...extra] = rest[0]!.split(".");
    ensure(!extra.length, "Invalid schedule review.");
    z.string()
      .regex(/^[a-f0-9]{12}$/)
      .parse(base);
    z.string()
      .regex(/^[a-f0-9]{12}$/)
      .parse(revision);
    const source = savedCommand?.(z.string().min(1).max(40).parse(target));
    const match = /^save-form ([a-f0-9-]{36}) ([\s\S]+)$/.exec(source || "");
    ensure(match, "This schedule review expired. Open Schedule again.");
    return `apply-schedule ${z.uuid().parse(match[1])} ${JSON.stringify({ form: JSON.parse(match[2]!), base, revision })}`;
  }
  if (prefix === "lux" && action === "confirm-fix") {
    ensure(rest.length === 1, "Invalid fix confirmation.");
    return `confirm-fix ${z.uuid().parse(target)} ${z
      .string()
      .regex(/^[a-f0-9]{24}$/)
      .parse(rest[0])}`;
  }
  if (prefix === "lux" && action === "runs-query") {
    ensure(rest.length === 1, "Invalid search page.");
    return runSearchPageCommand(
      savedCommand?.(z.string().min(1).max(40).parse(target)),
      rest[0],
    );
  }
  if (
    prefix === "lux" &&
    ["rules", "tool-list", "activity", "findings"].includes(action || "")
  ) {
    ensure(rest.length === 1, "Invalid page control.");
    return `${action} ${z.uuid().parse(target)} ${z.coerce.number().int().min(0).max(100000).parse(rest[0])}`;
  }
  if (prefix === "lux" && action === "settings" && rest.length === 1) {
    z.string().min(1).max(40).parse(rest[0]);
    return `settings ${z.uuid().parse(target)}`;
  }
  if (prefix === "lux" && action === "model-provider") {
    ensure(!rest.length && values.length === 1, "Choose one provider.");
    const provider = z.enum(providerIds).parse(values[0]);
    const selection =
      target === "none"
        ? ({ state: "needs-model", provider } as const)
        : selectModelProvider(
            { state: "selected", model: z.enum(MODEL_IDS).parse(target) },
            provider,
          );
    return `default-model-draft ${JSON.stringify(selection)}`;
  }
  if (
    prefix === "lux" &&
    (action === "default-model" || action === "model-choice")
  ) {
    ensure(!rest.length && values.length === 1, "Choose one model.");
    const provider = z.enum(providerIds).parse(target);
    const model = z.enum(MODEL_IDS).parse(values[0]);
    ensure(
      modelProvider(model) === provider,
      "Choose a model from this provider's list.",
    );
    return action === "default-model"
      ? `default-model ${model}`
      : `default-model-draft ${JSON.stringify({ state: "selected", model })}`;
  }
  if (prefix === "lux" && action === "model-save") {
    ensure(!rest.length && !values.length, "Invalid model confirmation.");
    return `default-model ${z.enum(MODEL_IDS).parse(target)}`;
  }
  if (prefix === "lux" && action === "default-key") {
    ensure(!rest.length && values.length === 1, "Choose one billing key.");
    return `default-key ${z.enum(providerIds).parse(target)} ${keyAlias.parse(values[0])}`;
  }
  ensure(prefix === "lux" && !rest.length, "Invalid Lux control.");
  const accountActions: Record<string, string> = {
    feed: "feed",
    "account-model": "default-model",
    "account-keys": "keys",
    "default-model-reset": "default-model reset",
  };
  if (action && Object.hasOwn(accountActions, action)) {
    ensure(!target, "Invalid control.");
    return accountActions[action]!;
  }
  if (action === "agents-latest") {
    ensure(!target, "Invalid control.");
    return "agents";
  }
  if (action === "choose-agent") {
    z.string().min(1).max(64).parse(target);
    return "agents 0";
  }
  if (action === "select-settings") {
    const section = selectedSettingsSection(values);
    ensure(
      section === "rules" || section === "tool-list",
      "Choose an editor from Advanced settings.",
    );
    return `${section} ${z.uuid().parse(target)} 0`;
  }
  if (action === "receipt") return "help";
  if (action === "edit") return `settings ${z.uuid().parse(target)}`;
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
    [
      "start",
      "preflight",
      "status",
      "pause",
      "resume",
      "stop",
      "close",
      "verify-fix",
      "cancel-fix",
      "cancel-schedule",
      "settings",
      "agent",
    ].includes(action || ""),
    "Unknown Lux control.",
  );
  return `${action} ${z.uuid().parse(target)}`;
}
export type AccountLimits = {
  limits: { concurrent_runs: number; monthly_minutes: number };
  allowance: { concurrent_runs: number; monthly_minutes: number };
};
export function discordModal(
  action: "create" | "edit" | "message" | "find-runs" | "limits",
  target?: string,
  agent?: Agent,
  account?: AccountLimits,
) {
  if (action === "create") return createAgentModal();
  if (action === "limits") {
    ensure(account, "Account limits are unavailable.");
    return new ModalBuilder()
      .setCustomId("lux:form-limits")
      .setTitle("Limits")
      .addLabelComponents(
        discordField(
          "concurrent",
          "Maximum concurrent runs",
          String(account.limits.concurrent_runs),
          6,
          true,
          `Up to ${account.allowance.concurrent_runs} on your account.`,
        ),
        discordField(
          "minutes",
          "Maximum minutes per month",
          String(account.limits.monthly_minutes),
          9,
          true,
          `Up to ${account.allowance.monthly_minutes} on your account.`,
        ),
      );
  }
  if (action === "find-runs")
    return new ModalBuilder()
      .setCustomId("lux:form-find-runs")
      .setTitle("Find a run")
      .addLabelComponents(
        discordField(
          "query",
          "Agent name or run ID (optional)",
          "",
          200,
          false,
        ),
        discordField(
          "date",
          "Started on, YYYY-MM-DD (optional)",
          "",
          10,
          false,
        ),
        discordField("timeZone", "Time zone for date", "UTC", 100),
      );
  z.uuid().parse(target);
  if (action === "edit") {
    ensure(agent, "Agent is unavailable.");
    return agentForm("basics", agent);
  }
  return new ModalBuilder()
    .setCustomId(`lux:form-message:${target}`)
    .setTitle("Send instruction")
    .addLabelComponents(
      discordField("instruction", "Instruction for this run", "", 4000),
    );
}
export function modalCommand(customId: string, get: (id: string) => string) {
  const [prefix, action, target, ...rest] = customId.split(":");
  ensure(prefix === "lux" && !rest.length, "Invalid Lux form.");
  if (action === "form-find-runs") {
    ensure(!target, "Invalid search form.");
    return `runs-search ${JSON.stringify(runSearchSchema.parse({ query: get("query"), date: get("date"), timeZone: get("timeZone") }))}`;
  }
  if (action === "form-limits") {
    ensure(!target, "Invalid limits form.");
    const whole = (id: string, label: string) =>
      z
        .string()
        .trim()
        .regex(/^\d{1,9}$/, `Enter ${label} as a whole number.`)
        .parse(get(id));
    return `limits ${whole("concurrent", "concurrent runs")} ${whole("minutes", "monthly minutes")}`;
  }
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
  return `configure ${target} ${JSON.stringify({ name: get("name"), task: get("task"), maxMinutes: number("minutes", 1, MAX_RUN_MINUTES), maxActions: number("actions", 5, 1000), maxFindings: number("findings", 1, 50) })}`;
}
