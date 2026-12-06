import type { FileMetadata } from "./project-files.ts";
import {
  operationalLogs,
  flushLogs,
  withLogContext,
} from "./operational-logs.ts";
import { log } from "./operational-logs.ts";
import {
  Client,
  Events,
  GatewayIntentBits,
  REST,
  Routes,
  MessageFlags,
} from "discord.js";
import * as z from "zod";
import { createHash } from "node:crypto";
import {
  agentForm,
  agentFormCommand,
  createAgentModal,
  createAgentModalOptions,
  formSections,
  selectedSettingsSection,
} from "./discord-forms.ts";
import { ensure, UserError } from "./domain.ts";
import type { Agent } from "./domain.ts";
import {
  renderDiscord,
  discordMessageResponse,
  hasDiscordReceipt,
  decodeDiscordResponse,
  componentCommand,
  discordModal,
  modalCommand,
  secretInput,
} from "./discord-components.ts";
import type { AccountLimits } from "./discord-components.ts";
import { pathToFileURL } from "node:url";
import type { Watch } from "./discord-store.ts";
import { DiscordStore } from "./discord-store.ts";
import {
  LuxDiscordAPI,
  LuxRequestError,
  parseDiscordCommand,
  mentionCommand,
  executeDiscordCommand,
  reportText,
  safeText,
} from "./discord-commands.ts";
import type { CommandResult, RunReport } from "./discord-commands.ts";
import { signDiscordAction } from "./discord-action-request.ts";
import {
  discordSlashCommand,
  discordSlashDefinition,
  discordModelChoices,
} from "./discord-slash.ts";
import {
  autocompleteChoices,
  discordSuggestions,
  suggestionChoicesSchema,
  suggestionKind,
  suggestionRequestSchema,
} from "./discord-suggestions.ts";
import type { SuggestionRequest } from "./discord-suggestions.ts";
import { terminalRun } from "./run-transitions.ts";

const snowflake = z.string().regex(/^\d{17,20}$/);
export const discordConfigSchema = z.object({
  token: z.string().min(20),
  applicationId: snowflake,
  guildId: snowflake,
  channelId: snowflake,
  userId: snowflake,
  luxToken: z.string().regex(/^lux_[A-Za-z0-9_-]{43}$/),
  origin: z.string().url(),
  statePath: z.string().min(1),
});
export function discordConfig() {
  return discordConfigSchema.parse({
    token: process.env.DISCORD_BOT_TOKEN,
    applicationId: process.env.DISCORD_APPLICATION_ID,
    guildId: process.env.DISCORD_GUILD_ID,
    channelId: process.env.DISCORD_CHANNEL_ID,
    userId: process.env.DISCORD_USER_ID,
    luxToken: process.env.DISCORD_LUX_API_TOKEN,
    origin: process.env.DISCORD_LUX_ORIGIN || process.env.APP_ORIGIN,
    statePath: process.env.DISCORD_STATE_PATH || ".lux-discord/state.sqlite",
  });
}
export function allowedMessage(
  config: { guildId: string; channelId: string; userId: string },
  message: {
    guildId: string | null;
    channelId: string;
    parentId?: string | null;
    author: { id: string; bot: boolean };
  },
) {
  return (
    message.guildId === config.guildId &&
    (message.channelId === config.channelId ||
      message.parentId === config.channelId) &&
    message.author.id === config.userId &&
    !message.author.bot
  );
}
// The owner token answers only the configured owner in the configured channel.
// Everyone else in a server is answered from the Lux account linked to them.
export function autocompleteSource(
  config: { guildId: string; channelId: string; userId: string },
  interaction: {
    guildId: string | null;
    channelId: string | null;
    parentId?: string | null;
    user: { id: string; bot: boolean };
  },
) {
  if (!interaction.guildId || !interaction.channelId || interaction.user.bot)
    return null;
  return allowedMessage(config, {
    guildId: interaction.guildId,
    channelId: interaction.channelId,
    parentId: interaction.parentId,
    author: interaction.user,
  })
    ? "owner"
    : "connected";
}
export function connectedMention(
  config: {
    guildId: string;
    channelId: string;
    userId: string;
    applicationId: string;
  },
  message: {
    id: string;
    guildId: string | null;
    channelId: string;
    content: string;
    author: { id: string; bot: boolean };
  },
) {
  if (allowedMessage(config, message) || !message.guildId || message.author.bot)
    return null;
  const text = mentionCommand(message.content, config.applicationId);
  return text === null
    ? null
    : {
        text,
        messageId: message.id,
        userId: message.author.id,
        workspaceId: message.guildId,
        channelId: message.channelId,
      };
}
export function finalReport(report: RunReport) {
  return (
    (terminalRun(report.run.state) &&
      (!report.worker ||
        ["retired", "blocked"].includes(report.worker.state))) ||
    (report.run.state === "blocked" &&
      (!report.worker || ["retired", "blocked"].includes(report.worker.state)))
  );
}
export function discordCommandSource(
  command: string,
  source: string | undefined,
  inThread: boolean,
) {
  if (
    command.startsWith("verify-fix ") ||
    ((command.startsWith("activity ") || command.startsWith("findings ")) &&
      !inThread)
  )
    return undefined;
  return source;
}
type DiscordDelivery = {
  edit(id: string, result: CommandResult, receipt: string): Promise<unknown>;
  send(
    result: CommandResult,
    receipt: string,
    since: number | null,
  ): Promise<string>;
};
// queued -> evaluated -> delivered. New messages wait for their owned destination;
// edits keep the trusted source channel, and lost responses recover by receipt.
export async function deliverDiscordResponse(
  store: DiscordStore,
  response: ReturnType<DiscordStore["pendingResponses"]>[number],
  delivery: DiscordDelivery,
) {
  const result = decodeDiscordResponse(response.response);
  result.channelId ||= response.channel_id || undefined;
  store.replyAttempt(response.id);
  if (!response.reply_id) {
    store.reply(
      response.id,
      await delivery.send(
        result,
        `out-${response.id}`,
        response.reply_attempt_at,
      ),
    );
  } else {
    try {
      if (response.reply_id === response.source_message_id && !result.card)
        store.reply(
          response.id,
          await delivery.send(
            result,
            `out-${response.id}`,
            response.reply_attempt_at,
          ),
        );
      else await delivery.edit(response.reply_id, result, `ack-${response.id}`);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === 10008))
        throw error;
      store.reply(
        response.id,
        await delivery.send(
          result,
          `out-${response.id}`,
          response.reply_attempt_at,
        ),
      );
    }
    if (response.reply_id === response.source_message_id)
      store.refreshProgress(response.reply_id);
  }
  store.delivered(response.id);
}
// Watching -> final: update the existing card, then finish. Only a deleted card
// needs a replacement; transient transport failures retain the pending watch.
export async function deliverDiscordWatch(
  store: DiscordStore,
  watch: Watch,
  report: RunReport,
  origin: string,
  delivery: DiscordDelivery,
) {
  if (report.run.fixCheck && !watch.progress_id) return;
  const result: CommandResult = {
    text: reportText(report, origin),
    channelId: watch.channel_id || undefined,
    card: { kind: "run", run: report.run, report },
  };
  const state = JSON.stringify(
    renderDiscord(result, origin, `ack-${watch.id}`),
  );
  let progress = watch.progress_id;
  if (progress && watch.last_state !== state) {
    try {
      await delivery.edit(progress, result, `ack-${watch.id}`);
      store.progress(watch.id, state);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === 10008))
        throw error;
      progress = null;
    }
  }
  if (!finalReport(report)) return;
  if (progress) {
    store.notified(watch.id, progress);
    return;
  }
  store.watchAttempt(watch.id);
  store.notified(
    watch.id,
    await delivery.send(result, `end-${watch.id}`, watch.attempt_at),
  );
}
// Unseen/changed/expired -> read and deliver -> remember revision.
// Unchanged for less than one minute -> skip the full report.
// Read or delivery failure -> keep the previous revision for retry.
// Manual refresh -> invalidate; terminal delivery -> finish the existing watch.
export async function pollDiscordWatch(
  store: DiscordStore,
  watch: Watch,
  api: Pick<LuxDiscordAPI, "request">,
  origin: string,
  delivery: DiscordDelivery,
  now = Date.now(),
) {
  const { revision } = await api.request<{ revision: string }>(
    `/runs/${watch.run_id}/revision`,
  );
  ensure(
    typeof revision === "string" && revision.length > 0,
    "Run revision is unavailable.",
    502,
  );
  const age = now - (watch.report_checked_at ?? 0);
  if (
    watch.report_revision === revision &&
    age >= 0 &&
    age < 60000 &&
    (!watch.progress_id || watch.last_state !== null)
  )
    return;
  const report = await api.request<RunReport>(`/runs/${watch.run_id}`);
  await deliverDiscordWatch(store, watch, report, origin, delivery);
  store.reportChecked(watch.id, revision, now);
}
export async function immediateDiscordResponse(
  command: string,
  api: Pick<LuxDiscordAPI, "request" | "origin">,
  id: string,
) {
  const parsed = parseDiscordCommand(command);
  if ((parsed.name !== "help" && parsed.name !== "commands") || parsed.argument)
    return null;
  const result = await executeDiscordCommand(api, parsed, id);
  return {
    components: renderDiscord(result, api.origin, id).components,
    flags: MessageFlags.Ephemeral | MessageFlags.IsComponentsV2,
    allowedMentions: { parse: [] as never[] },
  };
}

// Home and account controls answer inside the interaction, so their pickers stay
// visible only to the person using them. Each still calls the same Lux endpoint
// as its text command.
export function directDiscordCommand(command: string) {
  return [
    "home",
    "default-model",
    "default-model-draft",
    "keys",
    "default-key",
    "limits",
  ].includes(parseDiscordCommand(command).name);
}

type ChannelMessage = {
  id: string;
  content: string;
  nonce?: string | number;
  components?: unknown[];
  author: { id: string; bot?: boolean };
};
export async function discordHistory(
  fetchPage: (query: URLSearchParams) => Promise<ChannelMessage[]>,
  after: string,
) {
  const result: ChannelMessage[] = [];
  let query = new URLSearchParams({ after, limit: "100" });
  // ponytail: at most 1000 messages per recovery; use persisted pagination for busier channels.
  for (let page = 0; page < 10; page++) {
    const messages = await fetchPage(query);
    result.push(...messages.filter((m) => BigInt(m.id) > BigInt(after)));
    const oldest = messages.reduce(
      (id, m) => (BigInt(m.id) < BigInt(id) ? m.id : id),
      messages[0]?.id || after,
    );
    if (messages.length < 100 || BigInt(oldest) <= BigInt(after)) return result;
    query = new URLSearchParams({ before: oldest, limit: "100" });
  }
  throw new Error(
    "Discord history exceeds the recovery limit. The cursor was not advanced.",
  );
}

export async function runDiscordBot() {
  const startup = String((BigInt(Date.now()) - 1420070400000n) << 22n);
  const config = discordConfig(),
    api = new LuxDiscordAPI(config.origin, config.luxToken);
  // Forward through the existing signed bot identity, without Axiom credentials.
  operationalLogs().forward(async (events, signal) => {
    const body = JSON.stringify(events),
      timestamp = String(Date.now());
    const response = await fetch(
      `${config.origin}/api/integrations/discord/logs`,
      {
        method: "POST",
        redirect: "error",
        signal,
        headers: {
          "Content-Type": "application/json",
          "x-lux-timestamp": timestamp,
          "x-lux-signature": signDiscordAction(body, timestamp, config.token),
        },
        body,
      },
    );
    await response.body?.cancel();
    if (!response.ok) throw Error("Bot log delivery failed.");
  });
  const account = await api.request<{ owner: string }>("/account");
  const store = new DiscordStore(
    config.statePath,
    JSON.stringify([
      config.applicationId,
      config.guildId,
      config.channelId,
      config.userId,
      config.origin,
      account.owner,
    ]),
  );
  if (!store.setting("cursor")) store.set("cursor", startup);
  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages],
    allowedMentions: { parse: [] },
    rest: { timeout: 15000, retries: 2 },
  });
  const rest = new REST({ version: "10", timeout: 15000, retries: 2 }).setToken(
    config.token,
  );
  let stopping = false,
    busy = false,
    wakeRequested = false,
    historyReady = false,
    started = false,
    pendingMentions = 0;
  function runTick(periodic = false) {
    void tick(periodic).catch((error) =>
      log.error("Discord queue failed", error),
    );
  }
  function wake() {
    wakeRequested = true;
    runTick();
  }
  // Suggestions for a connected user come from their linked account only.
  async function chatSuggestions(
    suggestion: SuggestionRequest,
    messageId: string,
    identity: { userId: string; workspaceId: string; channelId: string },
    signal?: AbortSignal,
  ) {
    const body = JSON.stringify({
      kind: "discord",
      ...identity,
      messageId,
      mode: "suggest",
      suggestion,
    });
    const timestamp = String(Date.now());
    const response = await fetch(
      `${config.origin}/api/integrations/discord/runs`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-lux-timestamp": timestamp,
          "x-lux-signature": signDiscordAction(body, timestamp, config.token),
        },
        body,
        redirect: "error",
        signal: AbortSignal.any([
          AbortSignal.timeout(2500),
          ...(signal ? [signal] : []),
        ]),
      },
    );
    const data = await response.json();
    if (!response.ok)
      throw new LuxRequestError(
        response.status,
        typeof data.error === "string"
          ? safeText(data.error)
          : "Lux could not load suggestions.",
      );
    return suggestionChoicesSchema.parse(data.choices);
  }
  async function chatAction(
    action: {
      mode: "preview" | "start" | "command";
      text?: string;
      agentId?: string;
      revision?: string;
    },
    messageId: string,
    identity = {
      userId: config.userId,
      workspaceId: config.guildId,
      channelId: config.channelId,
    },
    useToken = true,
  ): Promise<CommandResult> {
    const body = JSON.stringify({
      kind: "discord",
      ...identity,
      messageId,
      ...action,
    });
    const timestamp = String(Date.now());
    const response = await fetch(
      `${config.origin}/api/integrations/discord/runs`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(useToken ? { authorization: `Bearer ${config.luxToken}` } : {}),
          "x-lux-timestamp": timestamp,
          "x-lux-signature": signDiscordAction(body, timestamp, config.token),
        },
        body,
        signal: AbortSignal.timeout(45000),
      },
    );
    const data = await response.json();
    if (!response.ok)
      throw new LuxRequestError(
        response.status,
        typeof data.error === "string"
          ? safeText(data.error)
          : "Lux could not prepare this agent.",
      );
    if (action.mode === "command") return data as CommandResult;
    if (action.mode === "preview") {
      const preview = z
        .discriminatedUnion("kind", [
          z.object({
            kind: z.literal("preview"),
            agent: z.object({
              id: z.uuid(),
              name: z.string(),
              target: z.string(),
              task: z.string(),
              maxMinutes: z.number(),
              maxCostCents: z.number(),
              revision: z.string(),
            }),
          }),
          z.object({
            kind: z.literal("choices"),
            agents: z.array(
              z.object({
                id: z.uuid(),
                name: z.string(),
                target: z.string(),
                task: z.string(),
                maxMinutes: z.number(),
                maxCostCents: z.number(),
                revision: z.string(),
              }),
            ),
            more: z.boolean(),
          }),
        ])
        .parse(data);
      return preview.kind === "preview"
        ? {
            text: "Review this agent before starting.",
            card: { kind: "chat-preview", agent: preview.agent, messageId },
          }
        : {
            text: "Choose an agent.",
            card: {
              kind: "chat-choices",
              agents: preview.agents,
              messageId,
              more: preview.more,
            },
          };
    }
    const run = z
      .union([
        z.object({
          runId: z.uuid(),
          link: z.url(),
          connected: z.boolean(),
          replayed: z.boolean().optional(),
        }),
        z.object({
          waiting: z.string(),
          link: z.url(),
          connected: z.boolean(),
          replayed: z.boolean().optional(),
        }),
      ])
      .parse(data);
    if ("waiting" in run) return { text: `${run.waiting}\n${run.link}` };
    return {
      text: `${run.replayed ? "Run already started" : "Run queued"}.\n${run.link}`,
      ...(run.connected ? {} : { runId: run.runId }),
    };
  }
  async function previousMessage(
    nonce: string,
    since: number,
    channelId = config.channelId,
  ) {
    const after = String(
      (BigInt(Math.max(1420070400000, since - 5000)) - 1420070400000n) << 22n,
    );
    const messages = await discordHistory(
      async (query) =>
        (await rest.get(Routes.channelMessages(channelId), {
          query,
        })) as ChannelMessage[],
      after,
    );
    const previous = messages.find(
      (m) =>
        m.author.id === config.applicationId && hasDiscordReceipt(m, nonce),
    );
    if (previous) return previous.id;
    return undefined;
  }
  async function send(
    result: CommandResult,
    nonce: string,
    since?: number | null,
  ) {
    if (since) {
      const previous = await previousMessage(
        nonce,
        since,
        result.channelId || config.channelId,
      );
      if (previous) return previous;
    }
    const channelId = result.channelId || config.channelId;
    const data = (await rest.post(Routes.channelMessages(channelId), {
      body: {
        ...renderDiscord(result, config.origin, nonce),
        nonce: nonce.slice(0, 25),
        enforce_nonce: true,
      },
    })) as { id: string };
    return data.id;
  }
  async function edit(id: string, result: CommandResult, receipt: string) {
    await rest.patch(
      Routes.channelMessage(result.channelId || config.channelId, id),
      {
        body: {
          ...renderDiscord(result, config.origin, receipt),
          content: null,
          embeds: [],
        },
      },
    );
  }
  function ingest(message: {
    id: string;
    content: string;
    guildId: string | null;
    channelId: string;
    author: { id: string; bot: boolean };
  }) {
    if (!allowedMessage(config, message)) return;
    const command = mentionCommand(message.content, config.applicationId);
    if (command === null) return;
    // Discord is a shared channel, never a credential input surface.
    if (secretInput(command)) {
      if (store.add(message.id, "invalid-secret-input")) wake();
      return;
    }
    if (
      store.add(
        message.id,
        command,
        Number((BigInt(message.id) >> 22n) + 1420070400000n),
      )
    )
      wake();
  }
  client.on(Events.MessageCreate, (message) => {
    try {
      if (allowedMessage(config, message)) {
        ingest(message);
        return;
      }
      const mention = connectedMention(config, message);
      if (!mention) return;
      const command = mention.text;
      if (pendingMentions >= 10) return;
      pendingMentions++;
      void (async () => {
        try {
          const result = secretInput(command)
            ? {
                text: "Remove credentials from this channel. Save them in Lux settings.",
              }
            : await chatAction(
                {
                  mode: /^(?:find|test|check|start)(?:\s|$)/i.test(command)
                    ? "preview"
                    : "command",
                  text: command,
                },
                mention.messageId,
                {
                  userId: mention.userId,
                  workspaceId: mention.workspaceId,
                  channelId: mention.channelId,
                },
                false,
              );
          await message.reply(
            discordMessageResponse(
              result,
              config.origin,
              `chat-${mention.messageId}`,
            ),
          );
        } catch (error) {
          try {
            await message.reply(
              discordMessageResponse(
                {
                  text:
                    error instanceof LuxRequestError ||
                    error instanceof UserError
                      ? error.message
                      : "Lux could not start this run.",
                },
                config.origin,
                `chat-${mention.messageId}`,
              ),
            );
          } catch (error) {
            log.error("Discord mention reply failed.", error);
          }
        } finally {
          pendingMentions--;
        }
      })();
    } catch (error) {
      log.error("Discord command admission failed", error);
    }
  });
  client.on(Events.InteractionCreate, async (interaction) => {
    if (interaction.isAutocomplete() && interaction.commandName === "lux") {
      try {
        const focused = interaction.options.getFocused(true);
        const subcommand = interaction.options.getSubcommand();
        if (focused.name === "model") {
          await interaction.respond(
            discordModelChoices(
              String(focused.value),
              subcommand === "default-model",
            ),
          );
          return;
        }
        const source = autocompleteSource(config, {
          guildId: interaction.guildId,
          channelId: interaction.channelId,
          parentId: interaction.channel?.isThread()
            ? interaction.channel.parentId
            : undefined,
          user: interaction.user,
        });
        const provider = interaction.options.getString("provider");
        const request = suggestionKind(subcommand, focused.name)
          ? suggestionRequestSchema.safeParse({
              subcommand,
              option: focused.name,
              query: String(focused.value).slice(0, 200),
              ...(subcommand === "default-key"
                ? {
                    provider: ["openai", "anthropic", "google"].includes(
                      provider || "",
                    )
                      ? provider
                      : null,
                  }
                : {}),
            })
          : undefined;
        await interaction.respond(
          source && request?.success
            ? await autocompleteChoices(
                (signal) =>
                  source === "owner"
                    ? discordSuggestions(api, request.data, signal)
                    : chatSuggestions(
                        request.data,
                        interaction.id,
                        {
                          userId: interaction.user.id,
                          workspaceId: interaction.guildId!,
                          channelId: interaction.channelId,
                        },
                        signal,
                      ),
                (error) => log.error("Discord suggestions failed", error),
              )
            : [],
        );
      } catch (error) {
        log.error("Discord autocomplete failed", error);
        await interaction.respond([]).catch(() => undefined);
      }
      return;
    }
    if (
      (interaction.isButton() || interaction.isStringSelectMenu()) &&
      interaction.customId.startsWith("lux:chat-")
    ) {
      try {
        const [prefix, action, messageId, agentFromButton, revision, ...extra] =
          interaction.customId.split(":");
        ensure(
          prefix === "lux" &&
            !extra.length &&
            ["chat-start", "chat-select", "chat-cancel"].includes(
              action || "",
            ) &&
            messageId &&
            /^\d{15,22}$/.test(messageId) &&
            interaction.guildId &&
            interaction.channelId &&
            interaction.message.author.id === config.applicationId,
          "Invalid agent control.",
        );
        const agentId =
          action === "chat-select" && interaction.isStringSelectMenu()
            ? z.array(z.uuid()).length(1).parse(interaction.values)[0]
            : agentFromButton;
        if (action !== "chat-cancel") z.uuid().parse(agentId);
        if (action === "chat-start")
          ensure(
            /^[a-f0-9]{12}$/.test(revision || ""),
            "Invalid agent control.",
          );
        const identity = {
          userId: interaction.user.id,
          workspaceId: interaction.guildId!,
          channelId: interaction.channelId!,
        };
        const useToken = allowedMessage(config, {
          guildId: interaction.guildId,
          channelId: interaction.channelId!,
          parentId: interaction.channel?.isThread()
            ? interaction.channel.parentId
            : undefined,
          author: interaction.user,
        });
        await interaction.deferUpdate();
        if (action === "chat-cancel") {
          await chatAction(
            { mode: "preview", text: "find a bug in my app" },
            messageId!,
            identity,
            useToken,
          );
          store.delivered(messageId!);
          await interaction.editReply({
            ...renderDiscord(
              { text: "Canceled." },
              config.origin,
              `chat-${messageId}`,
            ),
            flags: MessageFlags.IsComponentsV2,
          });
        } else {
          if (action === "chat-select") {
            const preview = await chatAction(
              { mode: "preview", agentId },
              messageId!,
              identity,
              useToken,
            );
            await interaction.editReply({
              ...renderDiscord(preview, config.origin, `chat-${messageId}`),
              flags: MessageFlags.IsComponentsV2,
            });
          } else {
            const started = await chatAction(
              { mode: "start", agentId, revision },
              messageId!,
              identity,
              useToken,
            );
            store.delivered(messageId!);
            if (started.runId) store.watchRun(messageId!, started.runId);
            await interaction.editReply({
              ...renderDiscord(started, config.origin, `chat-${messageId}`),
              flags: MessageFlags.IsComponentsV2,
            });
          }
        }
      } catch (error) {
        const message = safeText(
          error instanceof LuxRequestError || error instanceof UserError
            ? error.message
            : "Lux could not complete this action.",
        );
        if (interaction.deferred || interaction.replied)
          await interaction.followUp({
            content: message,
            flags: MessageFlags.Ephemeral,
          });
        else
          await interaction.reply({
            content: message,
            flags: MessageFlags.Ephemeral,
          });
      }
      return;
    }
    if (
      interaction.isButton() &&
      interaction.customId.startsWith("lux:alert-verify:")
    ) {
      try {
        const [prefix, action, webhookId, findingId, ...rest] =
          interaction.customId.split(":");
        ensure(
          prefix === "lux" &&
            action === "alert-verify" &&
            !rest.length &&
            webhookId &&
            findingId &&
            interaction.guildId &&
            interaction.channelId &&
            interaction.message.webhookId,
          "Invalid alert control.",
        );
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const body = JSON.stringify({
          kind: "discord",
          webhookId,
          findingId,
          userId: interaction.user.id,
          workspaceId: interaction.guildId,
          channelId: interaction.channelId,
          messageId: interaction.message.id,
          sourceWebhookId: interaction.message.webhookId,
        });
        const timestamp = String(Date.now());
        const response = await fetch(
          new URL("/api/integrations/discord/actions", config.origin),
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-lux-timestamp": timestamp,
              "x-lux-signature": signDiscordAction(
                body,
                timestamp,
                config.token,
              ),
            },
            body,
            redirect: "error",
            signal: AbortSignal.timeout(45000),
          },
        );
        const result = (await response.json()) as {
          link?: string;
          error?: string;
        };
        if (!response.ok || !result.link)
          throw new LuxRequestError(
            response.status,
            result.error || "Lux could not start the fix check.",
          );
        const link = result.link;
        await interaction.editReply(`Review fix check: ${link}`);
      } catch (error) {
        const message = safeText(
          error instanceof Error
            ? error.message
            : "Could not start the fix check.",
        );
        if (interaction.deferred || interaction.replied)
          await interaction.editReply(message);
        else
          await interaction.reply({
            content: message,
            flags: MessageFlags.Ephemeral,
          });
      }
      return;
    }
    if (
      !(
        interaction.isChatInputCommand() && interaction.commandName === "lux"
      ) &&
      !(
        (interaction.isButton() ||
          interaction.isStringSelectMenu() ||
          interaction.isModalSubmit()) &&
        interaction.customId.startsWith("lux:")
      )
    )
      return;
    try {
      if (
        interaction.isChatInputCommand() &&
        interaction.commandName === "lux" &&
        interaction.guildId &&
        !allowedMessage(config, {
          guildId: interaction.guildId,
          channelId: interaction.channelId,
          author: interaction.user,
        })
      ) {
        const text = discordSlashCommand(interaction.options);
        ensure(!secretInput(text), "Keep credentials in Lux settings.");
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const result = await chatAction(
          {
            mode: /^(?:agents|start)(?:\s|$)/i.test(text)
              ? "preview"
              : "command",
            text,
          },
          interaction.id,
          {
            userId: interaction.user.id,
            workspaceId: interaction.guildId,
            channelId: interaction.channelId,
          },
          false,
        );
        await interaction.editReply({
          ...renderDiscord(result, config.origin, `chat-${interaction.id}`),
          flags: MessageFlags.IsComponentsV2,
        });
        return;
      }
      if (
        !allowedMessage(config, {
          guildId: interaction.guildId,
          channelId: interaction.channelId || "",
          parentId: interaction.channel?.isThread()
            ? interaction.channel.parentId
            : undefined,
          author: interaction.user,
        }) ||
        ((interaction.isButton() || interaction.isStringSelectMenu()) &&
          interaction.message.author.id !== config.applicationId)
      ) {
        await interaction.reply({
          content:
            "This control is restricted to the configured Lux owner and channel.",
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      if (
        interaction.isChatInputCommand() &&
        interaction.options.getSubcommand(false) === "create"
      ) {
        await interaction.showModal(
          createAgentModal(await createAgentModalOptions(api)),
        );
        return;
      }
      if (
        interaction.isButton() &&
        interaction.customId === "lux:account-limits"
      ) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const account = await Promise.race([
            api.request<AccountLimits>("/account"),
            new Promise<never>((_, reject) => {
              timer = setTimeout(
                () =>
                  reject(
                    new Error(
                      "Your limits could not load in time. Press Limits again.",
                    ),
                  ),
                1800,
              );
            }),
          ]);
          await interaction.showModal(
            discordModal("limits", undefined, undefined, account),
          );
        } finally {
          clearTimeout(timer);
        }
        return;
      }
      if (interaction.isButton() || interaction.isStringSelectMenu()) {
        const [prefix, action, target, rawIndex, ...extra] =
          interaction.customId.split(":");
        const selectedAction =
          action === "select-settings"
            ? selectedSettingsSection(
                interaction.isStringSelectMenu() ? interaction.values : [],
              )
            : action;
        const section =
          selectedAction === "select-rule"
            ? "rule"
            : formSections.find((s) => s === selectedAction);
        if (
          action === "create" ||
          action === "find-runs" ||
          action === "message" ||
          section
        ) {
          ensure(prefix === "lux" && !extra.length, "Invalid form control.");
          if (action !== "create" && action !== "find-runs")
            z.uuid().parse(target);
          const index =
            action === "select-rule" && interaction.isStringSelectMenu()
              ? z.coerce
                  .number()
                  .int()
                  .min(0)
                  .max(99)
                  .parse(
                    z.array(z.string()).length(1).parse(interaction.values)[0],
                  )
              : rawIndex === undefined
                ? 0
                : z.coerce.number().int().min(0).max(99).parse(rawIndex);
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            const loaded = section
              ? await Promise.race([
                  (async () => {
                    const agent = await api.request<Agent>(`/agents/${target}`);
                    const files =
                      section === "files"
                        ? await api.request<FileMetadata[]>(
                            `/projects/${agent.projectId}/files`,
                          )
                        : [];
                    return { agent, files };
                  })(),
                  new Promise<never>((_, reject) => {
                    timer = setTimeout(
                      () =>
                        reject(
                          new Error(
                            "The agent could not load in time. Open Edit again.",
                          ),
                        ),
                      1800,
                    );
                  }),
                ])
              : undefined;
            await interaction.showModal(
              section && loaded
                ? agentForm(section, loaded.agent, index, loaded.files)
                : action === "create"
                  ? createAgentModal(await createAgentModalOptions(api))
                  : discordModal(
                      action as "create" | "message" | "find-runs",
                      target,
                    ),
            );
          } finally {
            clearTimeout(timer);
          }
          return;
        }
      }
      const command = interaction.isChatInputCommand()
        ? discordSlashCommand(interaction.options)
        : interaction.isModalSubmit()
          ? [
              "lux:form-create-v2",
              "lux:form-create-v3",
              "lux:form-create-v4",
            ].includes(interaction.customId) ||
            interaction.customId.startsWith("lux:form-budget-dollars:") ||
            formSections.some((s) =>
              interaction.customId.startsWith(`lux:form-${s}:`),
            )
            ? agentFormCommand(
                interaction.customId,
                (id) => interaction.fields.getTextInputValue(id),
                (id) => interaction.fields.getStringSelectValues(id),
              )
            : modalCommand(interaction.customId, (id) =>
                interaction.fields.getTextInputValue(id),
              )
          : componentCommand(
              interaction.customId,
              interaction.isStringSelectMenu() ? interaction.values : [],
              (id) => store.command(id),
            );
      const immediate = await immediateDiscordResponse(
        command,
        api,
        interaction.id,
      );
      if (immediate) {
        await interaction.reply(immediate);
        return;
      }
      if (directDiscordCommand(command)) {
        ensure(!secretInput(command), "Keep credentials in Lux settings.");
        const inPlace =
          interaction.isStringSelectMenu() ||
          (interaction.isButton() &&
            parseDiscordCommand(command).name === "default-model");
        if (inPlace) await interaction.deferUpdate();
        else await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        try {
          const result = await executeDiscordCommand(
            api,
            parseDiscordCommand(command),
            interaction.id,
          );
          await interaction.editReply({
            ...renderDiscord(result, config.origin, `direct-${interaction.id}`),
            flags: MessageFlags.IsComponentsV2,
          });
        } catch (error) {
          await interaction.followUp({
            content: safeText(
              error instanceof z.ZodError
                ? error.issues.map((i) => i.message).join("; ")
                : error instanceof Error
                  ? error.message
                  : "Lux could not complete this action.",
            ).slice(0, 1800),
            flags: MessageFlags.Ephemeral,
          });
        }
        return;
      }
      const source = discordCommandSource(
        command,
        interaction.isButton() ||
          interaction.isStringSelectMenu() ||
          (interaction.isModalSubmit() && interaction.isFromMessage())
          ? interaction.message.id
          : undefined,
        !!interaction.channel?.isThread(),
      );
      const requestKey =
        source && /^(start|confirm-fix|apply-schedule) /.test(command)
          ? createHash("sha256")
              .update(`${source}:${command}`)
              .digest("hex")
              .slice(0, 40)
          : undefined;
      const added = store.add(
        interaction.id,
        secretInput(command) ? "invalid-secret-input" : command,
        Date.now(),
        source,
        requestKey,
        interaction.channelId || undefined,
      );
      if (source && !interaction.isChatInputCommand())
        await interaction.deferUpdate();
      else await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      if (added) {
        wake();
        if (!source) {
          try {
            await interaction.deleteReply();
          } catch (error) {
            log.error("Discord acknowledgement cleanup failed", error);
          }
        }
      } else {
        await interaction.followUp({
          content: "Already requested. Check the run card.",
          flags: MessageFlags.Ephemeral,
        });
      }
    } catch (error) {
      const content = safeText(
        error instanceof z.ZodError
          ? error.issues.map((i) => i.message).join("; ")
          : error instanceof Error
            ? error.message
            : "The control could not be processed.",
      ).slice(0, 1800);
      try {
        if (interaction.deferred || interaction.replied)
          await interaction.editReply({ content });
        else
          await interaction.reply({ content, flags: MessageFlags.Ephemeral });
      } catch (error) {
        log.error("Discord interaction response failed", error);
      }
    }
  });
  client.on(Events.Error, (error) =>
    log.error("Discord connection error", error),
  );
  async function recover() {
    const channel = await client.channels.fetch(config.channelId);
    if (
      !channel ||
      !("permissionsFor" in channel) ||
      !channel
        .permissionsFor(config.applicationId)
        ?.has(["ViewChannel", "SendMessages", "ReadMessageHistory"])
    )
      throw new Error(
        "Lux needs View Channel, Send Messages, and Read Message History in the configured channel.",
      );
    const cursor = store.setting("cursor")!;
    const messages = await discordHistory(
      async (query) =>
        (await rest.get(Routes.channelMessages(config.channelId), {
          query,
        })) as ChannelMessage[],
      cursor,
    );
    for (const m of messages.sort((a, b) =>
      BigInt(a.id) < BigInt(b.id) ? -1 : 1,
    ))
      ingest({
        ...m,
        guildId: config.guildId,
        channelId: config.channelId,
        author: { id: m.author.id, bot: !!m.author.bot },
      });
    store.set(
      "cursor",
      messages.reduce(
        (id, m) => (BigInt(m.id) > BigInt(id) ? m.id : id),
        cursor,
      ),
    );
    historyReady = true;
  }
  async function tick(periodic = false) {
    if (busy || stopping || !started) return;
    busy = true;
    wakeRequested = false;
    try {
      if (periodic) {
        try {
          await recover();
        } catch (error) {
          historyReady = false;
          log.error(
            "Discord history recovery failed; check Read Message History permission.",
            error,
          );
        }
      }
      if (!historyReady) return;
      const row = store.next();
      if (row) {
        try {
          if (!row.reply_id && row.source_message_id)
            store.reply(row.id, row.source_message_id);
          if (Date.now() - row.created_at > 10 * 60000 && row.attempts === 0) {
            store.finish(
              row.id,
              "This command expired before execution. Send it again if still needed.",
            );
          } else {
            store.begin(row.id);
            const command = parseDiscordCommand(row.content);
            const result =
              command.name === "config" && !command.argument
                ? {
                    text: `Lux account connected.\nServer: ${config.guildId}\nChannel: ${config.channelId}\nAllowed user: ${config.userId}\nAPI: ${config.origin}\nHistory recovery: ${historyReady ? "ready" : "permission required"}\nUse limits to inspect your account allowance. API credentials expire; replace DISCORD_LUX_API_TOKEN before expiry. Keep secrets in Lux settings.`,
                  }
                : command.name === "invalid-secret-input"
                  ? {
                      text: "Command rejected: do not put credentials in Discord. Remove the message and use Lux account or project settings.",
                    }
                  : command.name === "start" ||
                      /^(find|test|check)\s/i.test(row.content)
                    ? await chatAction(
                        { mode: "preview", text: row.content },
                        row.id,
                      )
                    : await executeDiscordCommand(
                        api,
                        command,
                        row.request_key || row.id,
                      );
            store.finish(
              row.id,
              JSON.stringify(result),
              result.runId,
              result.channelId || row.channel_id || undefined,
            );
          }
        } catch (error) {
          const transient =
            error instanceof LuxRequestError
              ? [429, 500, 502, 503, 504].includes(error.status)
              : !(error instanceof z.ZodError) &&
                !(
                  error instanceof Error &&
                  ["UserError", "Error"].includes(error.name)
                );
          if (transient && row.attempts < 3) store.retry(row.id);
          else
            store.finish(
              row.id,
              `Command failed: ${error instanceof z.ZodError ? error.issues.map((i) => i.message).join("; ") : safeText(error instanceof Error ? error.message : "Unknown failure")}`,
            );
        }
      }
      const pending = row ? store.pendingResponses(row.id) : [];
      if (periodic)
        pending.push(
          ...store.pendingResponses().filter((r) => r.id !== row?.id),
        );
      for (const response of pending) {
        try {
          await deliverDiscordResponse(store, response, { send, edit });
        } catch (error) {
          log.error("Discord response delivery pending", response.id, error);
        }
      }
      if (!periodic) return;
      for (const watch of store.watches()) {
        try {
          await pollDiscordWatch(store, watch, api, config.origin, {
            edit,
            send,
          });
        } catch (error) {
          log.error("Discord final report pending", watch.run_id, error);
        }
      }
      store.prune();
    } finally {
      busy = false;
      if (!stopping && (wakeRequested || (historyReady && store.next())))
        queueMicrotask(() => runTick());
    }
  }
  async function shutdown() {
    if (stopping) return;
    stopping = true;
    clearInterval(timer);
    client.destroy();
    while (busy) await new Promise((r) => setTimeout(r, 100));
    store.close();
    await flushLogs();
  }
  const timer = setInterval(() => runTick(true), 10000);
  process.once("SIGTERM", () => void shutdown());
  process.once("SIGINT", () => void shutdown());
  try {
    const identity = (await rest.get(Routes.user("@me"))) as { id: string };
    if (identity.id !== config.applicationId)
      throw new Error("Discord application identity mismatch.");
    const definition = discordSlashDefinition();
    const existing = (await rest.get(
      Routes.applicationGuildCommands(config.applicationId, config.guildId),
    )) as { id: string; name: string }[];
    const previous = existing.find((c) => c.name === "lux");
    await (previous
      ? rest.patch(
          Routes.applicationGuildCommand(
            config.applicationId,
            config.guildId,
            previous.id,
          ),
          { body: definition.toJSON() },
        )
      : rest.post(
          Routes.applicationGuildCommands(config.applicationId, config.guildId),
          { body: definition.toJSON() },
        ));
    await client.login(config.token);
    await new Promise<void>((resolve) =>
      client.isReady()
        ? resolve()
        : client.once(Events.ClientReady, () => resolve()),
    );
    withLogContext({ service: "lux-discord" }, () =>
      log.info("Lux Discord connected"),
    );
    await recover();
    started = true;
    await tick();
  } catch (error) {
    await shutdown();
    throw error;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await runDiscordBot().catch(async (error) => {
    log.error("Lux Discord startup failed", error);
    process.exitCode = 1;
    await flushLogs();
  });
