import {
  Client,
  Events,
  GatewayIntentBits,
  REST,
  Routes,
  SlashCommandBuilder,
  MessageFlags,
} from "discord.js";
import { z } from "zod";
import { pathToFileURL } from "node:url";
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
import type { RunReport } from "./discord-commands.ts";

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
    author: { id: string; bot: boolean };
  },
) {
  return (
    message.guildId === config.guildId &&
    message.channelId === config.channelId &&
    message.author.id === config.userId &&
    !message.author.bot
  );
}
export function finalReport(report: RunReport) {
  return (
    (["completed", "stopped", "failed"].includes(report.run.state) &&
      (!report.worker ||
        ["retired", "blocked"].includes(report.worker.state))) ||
    (report.run.state === "blocked" &&
      (!report.worker || ["retired", "blocked"].includes(report.worker.state)))
  );
}

type ChannelMessage = {
  id: string;
  content: string;
  nonce?: string | number;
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
    historyReady = false,
    started = false;
  const payload = (content: string) => ({
    content,
    allowed_mentions: { parse: [] },
  });
  async function previousMessage(nonce: string, since: number) {
    const after = String(
      (BigInt(Math.max(1420070400000, since - 5000)) - 1420070400000n) << 22n,
    );
    const messages = await discordHistory(
      async (query) =>
        (await rest.get(Routes.channelMessages(config.channelId), {
          query,
        })) as ChannelMessage[],
      after,
    );
    const previous = messages.find(
      (m) =>
        m.author.id === config.applicationId &&
        (String(m.nonce) === nonce ||
          m.content.endsWith(`\nReference: ${nonce}`)),
    );
    if (previous) return previous.id;
    return undefined;
  }
  async function send(text: string, nonce: string, since?: number | null) {
    if (since) {
      const previous = await previousMessage(nonce, since);
      if (previous) return previous;
    }
    const data = (await rest.post(Routes.channelMessages(config.channelId), {
      body: {
        ...payload(
          (text.length <= 1800
            ? text
            : text.slice(0, 1650) + `\nFull results: ${config.origin}`) +
            `\nReference: ${nonce}`,
        ),
        nonce: nonce.slice(0, 25),
        enforce_nonce: true,
      },
    })) as { id: string };
    return data.id;
  }
  async function edit(id: string, text: string) {
    await rest.patch(Routes.channelMessage(config.channelId, id), {
      body: payload(
        text.length <= 1900
          ? text
          : text.slice(0, 1750) +
              `\nResponse shortened. Full records: ${config.origin}`,
      ),
    });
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
    if (
      /(?:sk-[A-Za-z0-9_-]{16,}|lux_[A-Za-z0-9_-]{43}|\b(?:password|api_key|token|secret)\s*[:=]\s*\S+)/i.test(
        command,
      )
    ) {
      store.add(message.id, "invalid-secret-input");
      return;
    }
    store.add(
      message.id,
      command,
      Number((BigInt(message.id) >> 22n) + 1420070400000n),
    );
  }
  client.on(Events.MessageCreate, (message) => {
    try {
      ingest(message);
    } catch (error) {
      console.error(
        "Discord command admission failed",
        error instanceof Error ? error.name : "Error",
      );
    }
  });
  client.on(Events.InteractionCreate, async (interaction) => {
    if (!interaction.isChatInputCommand() || interaction.commandName !== "lux")
      return;
    try {
      if (
        interaction.guildId !== config.guildId ||
        interaction.channelId !== config.channelId ||
        interaction.user.id !== config.userId
      ) {
        await interaction.reply({
          content:
            "This command is restricted to the configured Lux owner and channel.",
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const command = interaction.options.getString("command", true);
      if (
        /(?:sk-[A-Za-z0-9_-]{16,}|lux_[A-Za-z0-9_-]{43}|\b(?:password|api_key|token|secret)\s*[:=]\s*\S+)/i.test(
          command,
        )
      )
        store.add(interaction.id, "invalid-secret-input");
      else store.add(interaction.id, command);
      await interaction.editReply(
        "Command received. The result will appear in this channel.",
      );
    } catch (error) {
      console.error(
        "Discord interaction failed",
        error instanceof Error ? error.name : "Error",
      );
    }
  });
  client.on(Events.Error, (error) =>
    console.error("Discord connection error", error.name),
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
  async function tick() {
    if (busy || stopping || !started) return;
    busy = true;
    try {
      try {
        await recover();
      } catch {
        historyReady = false;
        console.error(
          "Discord history recovery failed; check Read Message History permission.",
        );
      }
      if (!historyReady) return;
      const row = store.next();
      if (row) {
        try {
          if (!row.reply_id) {
            store.replyAttempt(row.id);
            const reply = await send(
              "Lux received your command. Checking account and limits…",
              `ack-${row.id}`,
              row.reply_attempt_at,
            );
            store.reply(row.id, reply);
          }
          if (Date.now() - row.created_at > 10 * 60000 && row.attempts === 0) {
            store.finish(
              row.id,
              "This command expired before execution. Send it again if still needed.",
            );
          } else {
            store.begin(row.id);
            const command = parseDiscordCommand(row.content);
            const result =
              command.name === "config"
                ? {
                    text: `Lux account connected.\nServer: ${config.guildId}\nChannel: ${config.channelId}\nAllowed user: ${config.userId}\nAPI: ${config.origin}\nHistory recovery: ${historyReady ? "ready" : "permission required"}\nUse limits to inspect your account allowance. API credentials expire; replace DISCORD_LUX_API_TOKEN before expiry. Keep secrets in Lux settings.`,
                  }
                : command.name === "invalid-secret-input"
                  ? {
                      text: "Command rejected: do not put credentials in Discord. Remove the message and use Lux account or project settings.",
                    }
                  : await executeDiscordCommand(api, command, row.id);
            store.finish(row.id, result.text, result.runId);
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
              `Command failed: ${error instanceof z.ZodError ? error.issues.map((i) => i.message).join("; ") : safeText(error instanceof Error ? error.message : "Unknown failure")}. No automatic new run was requested. Use status or agents to check saved state.`,
            );
        }
      }
      for (const response of store.pendingResponses()) {
        try {
          try {
            await edit(response.reply_id, response.response);
          } catch (error) {
            if (!(
              error instanceof Error &&
              "code" in error &&
              error.code === 10008
            ))
              throw error;
            const reply = await send(
              response.response,
              `out-${response.id}`,
              response.reply_attempt_at,
            );
            store.reply(response.id, reply);
          }
          store.delivered(response.id);
        } catch {
          console.error("Discord response delivery pending", response.id);
        }
      }
      for (const watch of store.watches()) {
        try {
          const report = await api.request<RunReport>(`/runs/${watch.run_id}`);
          if (!finalReport(report)) continue;
          store.watchAttempt(watch.id);
          const message = await send(
            reportText(report, config.origin),
            `end-${watch.id}`,
            watch.attempt_at,
          );
          store.notified(watch.id, message);
        } catch {
          console.error("Discord final report pending", watch.run_id);
        }
      }
      store.prune();
    } finally {
      busy = false;
    }
  }
  async function shutdown() {
    if (stopping) return;
    stopping = true;
    clearInterval(timer);
    client.destroy();
    while (busy) await new Promise((r) => setTimeout(r, 100));
    store.close();
  }
  const timer = setInterval(() => {
    void tick().catch((error) =>
      console.error(
        "Discord queue failed",
        error instanceof Error ? error.name : "Error",
      ),
    );
  }, 10000);
  process.once("SIGTERM", () => void shutdown());
  process.once("SIGINT", () => void shutdown());
  try {
    const identity = (await rest.get(Routes.user("@me"))) as { id: string };
    if (identity.id !== config.applicationId)
      throw new Error("Discord application identity mismatch.");
    const definition = new SlashCommandBuilder()
      .setName("lux")
      .setDescription("Create and control scoped Lux testing agents")
      .addStringOption((option) =>
        option
          .setName("command")
          .setDescription("Use help to list commands")
          .setRequired(true)
          .setMaxLength(6000),
      );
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
    console.log("Lux Discord connected", config.guildId, config.channelId);
    await recover();
    started = true;
    await tick();
  } catch (error) {
    await shutdown();
    throw error;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await runDiscordBot().catch((error) => {
    console.error(
      "Lux Discord startup failed",
      error instanceof Error ? safeText(error.message) : "Error",
    );
    process.exitCode = 1;
  });
