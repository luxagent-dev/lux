import { createHash, createPublicKey, verify } from "node:crypto";
import * as z from "zod";
import type { FileMetadata } from "./project-files.ts";
import type { Agent } from "./domain.ts";
import { ensure, UserError } from "./domain.ts";
import { appOrigin } from "./agent-oauth.ts";
import { chatAPI } from "./chat-commands.ts";
import { prepareChatRun, startChatRun } from "./chat-run.ts";
import type { ChatRunInput } from "./chat-run.ts";
import { startChatFix } from "./chat-fix-action.ts";
import { secretInput } from "./chat-secret-input.ts";
import { database } from "./postgres.ts";
import {
  agentForm,
  agentFormCommand,
  createAgentModal,
  createAgentModalOptions,
  formSections,
  selectedSettingsSection,
} from "./discord-forms.ts";
import {
  componentCommand,
  discordModal,
  modalCommand,
  renderDiscord,
} from "./discord-components.ts";
import type { AccountLimits } from "./discord-components.ts";
import {
  executeDiscordCommand,
  LuxRequestError,
  parseDiscordCommand,
  privateCommand,
  safeText,
} from "./discord-commands.ts";
import type { CommandResult } from "./discord-commands.ts";
import { discordModelChoices, discordSlashCommand } from "./discord-slash.ts";
import {
  autocompleteChoices,
  discordSuggestions,
  suggestionKind,
  suggestionRequestSchema,
} from "./discord-suggestions.ts";
import { log } from "./operational-logs.ts";

// Discord posts every slash command, button, menu and form here. Lux answers
// within Discord's three-second limit and finishes slow work after the
// response, through the interaction's own webhook. Nothing stays connected.

const DISCORD_API = "https://discord.com/api/v10";
const ED25519_SPKI = Buffer.from("302a300506032b6570032100", "hex");
const EPHEMERAL = 1 << 6;
const THREAD_TYPES = new Set([10, 11, 12]);
const MAX_BODY = 65536;

const snowflake = z.string().regex(/^\d{15,22}$/);
const user = z.object({ id: snowflake, bot: z.boolean().optional() });
type Option = {
  name: string;
  type: number;
  value?: string | number | boolean;
  focused?: boolean;
  options?: Option[];
};
const option: z.ZodType<Option> = z.lazy(() =>
  z.object({
    name: z.string().max(100),
    type: z.number().int(),
    value: z.union([z.string(), z.number(), z.boolean()]).optional(),
    focused: z.boolean().optional(),
    options: z.array(option).max(25).optional(),
  }),
);
const interactionSchema = z.object({
  id: snowflake,
  application_id: snowflake,
  type: z.number().int(),
  token: z.string().min(1).max(1000),
  guild_id: snowflake.optional(),
  channel_id: snowflake.optional(),
  channel: z
    .object({
      id: snowflake,
      type: z.number().int(),
      parent_id: snowflake.nullish(),
    })
    .optional(),
  member: z.object({ user }).optional(),
  user: user.optional(),
  message: z
    .object({
      id: snowflake,
      author: user.optional(),
      webhook_id: snowflake.optional(),
    })
    .optional(),
  data: z
    .object({
      name: z.string().max(100).optional(),
      custom_id: z.string().max(100).optional(),
      values: z.array(z.string().max(100)).max(25).optional(),
      options: z.array(option).max(25).optional(),
      components: z.array(z.unknown()).max(25).optional(),
    })
    .optional(),
});
export type DiscordInteraction = z.infer<typeof interactionSchema>;

const PING = 1,
  COMMAND = 2,
  COMPONENT = 3,
  AUTOCOMPLETE = 4,
  MODAL = 5;

async function readBody(request: Request) {
  const reader = request.body?.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  if (reader)
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        ensure(bytes <= MAX_BODY, "Discord request is too large.", 413);
        chunks.push(value);
      }
    } finally {
      await reader.cancel();
    }
  return Buffer.concat(chunks);
}

// Discord signs each request with the application's Ed25519 key. Unsigned,
// altered or stale requests are refused before anything reads them.
export async function verifyDiscordInteraction(
  request: Request,
  now = Date.now(),
) {
  const key = process.env.DISCORD_PUBLIC_KEY || "";
  ensure(
    /^[a-f0-9]{64}$/i.test(key),
    "Discord interactions are not configured.",
    503,
  );
  const signature = request.headers.get("x-signature-ed25519") || "";
  const timestamp = request.headers.get("x-signature-timestamp") || "";
  const body = await readBody(request);
  ensure(
    /^[a-f0-9]{128}$/i.test(signature) &&
      /^\d{1,12}$/.test(timestamp) &&
      verify(
        null,
        Buffer.concat([Buffer.from(timestamp), body]),
        createPublicKey({
          key: Buffer.concat([ED25519_SPKI, Buffer.from(key, "hex")]),
          format: "der",
          type: "spki",
        }),
        Buffer.from(signature, "hex"),
      ),
    "Discord request is invalid.",
    401,
  );
  ensure(
    Math.abs(now / 1000 - Number(timestamp)) <= 300,
    "Discord request expired.",
    401,
  );
  const interaction = interactionSchema.parse(JSON.parse(body.toString()));
  const application = process.env.DISCORD_APPLICATION_ID;
  ensure(
    !application || interaction.application_id === application,
    "Discord request is invalid.",
    401,
  );
  return interaction;
}

function notice(text: string) {
  return {
    type: 4,
    data: {
      content: safeText(text).slice(0, 1800),
      flags: EPHEMERAL,
      allowed_mentions: { parse: [] },
    },
  };
}
function failureText(error: unknown, fallback: string) {
  return safeText(
    error instanceof z.ZodError
      ? error.issues.map((issue) => issue.message).join("; ")
      : error instanceof LuxRequestError || error instanceof UserError
        ? error.message
        : fallback,
  ).slice(0, 1800);
}

async function webhook(
  interaction: DiscordInteraction,
  method: "PATCH" | "POST",
  path: string,
  body: unknown,
) {
  const response = await fetch(
    `${DISCORD_API}/webhooks/${interaction.application_id}/${interaction.token}${path}`,
    {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    },
  );
  await response.body?.cancel();
  if (!response.ok)
    throw new Error(`Discord follow-up failed with status ${response.status}.`);
}
const editOriginal = (interaction: DiscordInteraction, body: unknown) =>
  webhook(interaction, "PATCH", "/messages/@original", body);
const followUp = (interaction: DiscordInteraction, body: unknown) =>
  webhook(interaction, "POST", "", body);

// Fix checks and run activity belong in the run's own thread. The interaction
// webhook can only answer in the current channel, so those use the bot.
async function postToChannel(channelId: string, body: unknown) {
  const token = process.env.DISCORD_BOT_TOKEN;
  ensure(token, "Discord is not configured.", 503);
  const response = await fetch(
    `${DISCORD_API}/channels/${channelId}/messages`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bot ${token}`,
      },
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    },
  );
  await response.body?.cancel();
  if (!response.ok)
    throw new Error(`Discord message failed with status ${response.status}.`);
}

// A thread belongs to the channel connection of its parent channel.
export function discordChatInput(
  interaction: DiscordInteraction,
  messageId = interaction.id,
): ChatRunInput {
  const person = interaction.member?.user ?? interaction.user;
  ensure(
    interaction.guild_id && interaction.channel_id && person && !person.bot,
    "Use Lux in a server channel connected to your Lux account.",
    403,
  );
  const channel = interaction.channel;
  return {
    kind: "discord",
    userId: person.id,
    workspaceId: interaction.guild_id,
    channelId:
      channel && THREAD_TYPES.has(channel.type) && channel.parent_id
        ? channel.parent_id
        : interaction.channel_id,
    messageId,
  };
}

function subcommand(interaction: DiscordInteraction) {
  const first = interaction.data?.options?.[0];
  return first?.type === 1 ? first : undefined;
}
// The option reader of the shared slash parser, over Discord's raw payload.
export function slashOptions(interaction: DiscordInteraction) {
  const group = subcommand(interaction);
  const values = group ? group.options || [] : interaction.data?.options || [];
  const read = (name: string, required = false) => {
    const value = values.find((item) => item.name === name)?.value;
    ensure(value !== undefined || !required, `Supply ${name}.`);
    return value;
  };
  return {
    getSubcommand: ((required?: boolean) => {
      ensure(group || required === false, "Choose a Lux command.");
      return group?.name ?? null;
    }) as (required?: boolean) => string,
    getString: ((name: string, required?: boolean) => {
      const value = read(name, required);
      return value === undefined ? null : String(value);
    }) as (name: string, required?: boolean) => string,
    getInteger: ((name: string, required?: boolean) => {
      const value = read(name, required);
      return value === undefined ? null : z.number().int().parse(value);
    }) as (name: string, required?: boolean) => number,
  };
}

// Modal values arrive as nested components. Labels hold one input each; older
// action rows hold a list of inputs.
export function modalFields(components: readonly unknown[] = []) {
  const text = new Map<string, string>();
  const selects = new Map<string, string[]>();
  const visit = (value: unknown) => {
    if (!value || typeof value !== "object") return;
    const item = value as {
      custom_id?: unknown;
      value?: unknown;
      values?: unknown;
      component?: unknown;
      components?: unknown;
    };
    if (typeof item.custom_id === "string") {
      if (typeof item.value === "string") text.set(item.custom_id, item.value);
      if (Array.isArray(item.values))
        selects.set(item.custom_id, item.values.map(String));
    }
    if (item.component) visit(item.component);
    if (Array.isArray(item.components)) item.components.forEach(visit);
  };
  components.forEach(visit);
  return {
    text: (id: string) => text.get(id) as string,
    selections: (id: string) => selects.get(id) || [],
  };
}

const deadline = <T>(work: Promise<T>, message: string, ms = 2000) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new UserError(message, 504)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
};
const modal = (value: { toJSON(): unknown }) => ({
  type: 9,
  data: value.toJSON(),
});

// Home and account controls answer only the person using them.
export function directDiscordCommand(command: string) {
  if (previewDiscordCommand(command, false)) return false;
  return (
    privateCommand(command) ||
    ["help", "commands", "home", "default-model"].includes(
      parseDiscordCommand(command).name,
    )
  );
}
// Free text that names an app goes through the start preview.
export function previewDiscordCommand(command: string, slash: boolean) {
  return (
    parseDiscordCommand(command).name === "start" ||
    /^(?:find|test|check)\s/i.test(command.trim()) ||
    (slash && command.trim().toLowerCase() === "agents")
  );
}
// Commands that show a run's activity or findings outside a thread, or start a
// fix check, answer with a new message instead of editing their card.
export function editsCard(command: string, inThread: boolean) {
  return !(
    command.startsWith("verify-fix ") ||
    ((command.startsWith("activity ") || command.startsWith("findings ")) &&
      !inThread)
  );
}

type Later = (work: () => Promise<void>) => void;
type Mode = "update" | "reply" | "private";

async function savedCommand(connectionId: string, id: string) {
  const row = (
    await database().query(
      "SELECT content FROM lux_discord_commands WHERE webhook_id=$1 AND id=$2 AND created_at>now()-interval '1 day'",
      [connectionId, id],
    )
  ).rows[0] as { content: string } | undefined;
  return row?.content;
}
async function saveCommand(connectionId: string, id: string, content: string) {
  await database().query(
    `INSERT INTO lux_discord_commands(webhook_id,id,content) VALUES($1,$2,$3)
     ON CONFLICT(webhook_id,id) DO UPDATE SET content=excluded.content,created_at=now()`,
    [connectionId, id, content],
  );
}

function previewResult(
  preview: Awaited<ReturnType<typeof prepareChatRun>>,
  messageId: string,
): CommandResult {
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

async function deliver(
  interaction: DiscordInteraction,
  mode: Mode,
  result: CommandResult,
  receipt: string,
) {
  const origin = appOrigin();
  const body = renderDiscord(result, origin, receipt);
  const here = interaction.channel_id;
  if (result.channelId && result.channelId !== here) {
    await postToChannel(result.channelId, body);
    const posted = `Posted in <#${result.channelId}>.`;
    if (mode === "update")
      await followUp(interaction, { content: posted, flags: EPHEMERAL });
    else await editOriginal(interaction, { content: posted });
    return;
  }
  if (mode === "update" && !result.card) await followUp(interaction, body);
  else await editOriginal(interaction, body);
}
async function deliverFailure(
  interaction: DiscordInteraction,
  mode: Mode,
  error: unknown,
) {
  const fallback = "Lux could not complete this action.";
  const content = failureText(error, fallback);
  if (!(error instanceof LuxRequestError || error instanceof UserError))
    log.error("Discord interaction failed", error);
  try {
    // The first answer to a deferred command keeps that command's visibility,
    // so the channel's answer goes first and the reason follows in private.
    if (mode !== "update")
      await editOriginal(interaction, {
        content: mode === "private" ? content : fallback,
        allowed_mentions: { parse: [] },
      });
    if (mode === "update" || (mode === "reply" && content !== fallback))
      await followUp(interaction, {
        content,
        flags: EPHEMERAL,
        allowed_mentions: { parse: [] },
      });
  } catch (failure) {
    log.error("Discord interaction reply failed", failure);
  }
}

// Answer within three seconds, then finish the work after the response.
function deferred(
  interaction: DiscordInteraction,
  later: Later,
  mode: Mode,
  work: () => Promise<{ result: CommandResult; receipt: string }>,
) {
  later(async () => {
    try {
      const { result, receipt } = await work();
      await deliver(interaction, mode, result, receipt);
    } catch (error) {
      await deliverFailure(interaction, mode, error);
    }
  });
  return mode === "update"
    ? { type: 6 }
    : { type: 5, data: mode === "private" ? { flags: EPHEMERAL } : {} };
}

async function autocomplete(interaction: DiscordInteraction) {
  const group = subcommand(interaction);
  const focused = (group?.options || []).find((item) => item.focused);
  if (!group || !focused) return { type: 8, data: { choices: [] } };
  const query = String(focused.value ?? "").slice(0, 200);
  if (focused.name === "model")
    return {
      type: 8,
      data: {
        choices: discordModelChoices(query, group.name === "default-model"),
      },
    };
  const provider = group.options?.find((item) => item.name === "provider");
  const request = suggestionKind(group.name, focused.name)
    ? suggestionRequestSchema.safeParse({
        subcommand: group.name,
        option: focused.name,
        query,
        ...(group.name === "default-key"
          ? {
              provider: ["openai", "anthropic", "google"].includes(
                String(provider?.value ?? ""),
              )
                ? provider!.value
                : null,
            }
          : {}),
      })
    : undefined;
  if (!request?.success) return { type: 8, data: { choices: [] } };
  const choices = await autocompleteChoices(
    async (signal) => {
      const { api } = await chatAPI(discordChatInput(interaction));
      return discordSuggestions(api, request.data, signal);
    },
    (error) => {
      if (!(error instanceof UserError))
        log.error("Discord suggestions failed", error);
    },
  );
  return { type: 8, data: { choices } };
}

// Preview, choose, start or cancel a saved agent from a preview card.
async function chatControl(interaction: DiscordInteraction, later: Later) {
  const [prefix, action, messageId, agentFromButton, revision, ...extra] =
    interaction.data!.custom_id!.split(":");
  ensure(
    prefix === "lux" &&
      !extra.length &&
      ["chat-start", "chat-select", "chat-cancel"].includes(action || "") &&
      messageId &&
      /^\d{15,22}$/.test(messageId) &&
      interaction.message?.author?.id === interaction.application_id,
    "Invalid agent control.",
  );
  const receipt = `chat-${messageId}`;
  if (action === "chat-cancel")
    return {
      type: 7,
      data: renderDiscord({ text: "Canceled." }, appOrigin(), receipt),
    };
  const agentId =
    action === "chat-select"
      ? z.array(z.uuid()).length(1).parse(interaction.data?.values)[0]!
      : z.uuid().parse(agentFromButton);
  if (action === "chat-start")
    ensure(/^[a-f0-9]{12}$/.test(revision || ""), "Invalid agent control.");
  const input = discordChatInput(interaction, messageId);
  return deferred(interaction, later, "update", async () => {
    if (action === "chat-select")
      return {
        result: previewResult(
          await prepareChatRun(input, undefined, agentId),
          messageId,
        ),
        receipt,
      };
    const run = await startChatRun(input, undefined, agentId, revision);
    return {
      result: {
        text:
          "waiting" in run
            ? `${run.waiting}\n${run.link}`
            : `${run.replayed ? "Run already started" : "Run queued"}.\n${run.link}`,
        card: { kind: "notice" },
      },
      receipt,
    };
  });
}

// A fix check button on an alert opens the finding for its review.
async function alertControl(interaction: DiscordInteraction, later: Later) {
  const [prefix, action, webhookId, findingId, ...rest] =
    interaction.data!.custom_id!.split(":");
  ensure(
    prefix === "lux" &&
      action === "alert-verify" &&
      !rest.length &&
      webhookId &&
      findingId &&
      interaction.message?.webhook_id,
    "Invalid alert control.",
  );
  const input = discordChatInput(interaction);
  later(async () => {
    try {
      const link = await startChatFix(
        {
          kind: "discord",
          webhookId,
          findingId,
          userId: input.userId,
          workspaceId: input.workspaceId,
          channelId: interaction.channel_id!,
          messageId: interaction.message!.id,
          sourceWebhookId: interaction.message!.webhook_id,
        },
        true,
      );
      await editOriginal(interaction, { content: `Review fix check: ${link}` });
    } catch (error) {
      await deliverFailure(interaction, "private", error);
    }
  });
  return { type: 5, data: { flags: EPHEMERAL } };
}

// Forms that show saved values load them first. Discord allows three seconds.
async function formFor(
  interaction: DiscordInteraction,
  command: string | undefined,
) {
  const customId = interaction.data?.custom_id;
  if (interaction.type === COMMAND && command === "create") {
    const { api } = await chatAPI(discordChatInput(interaction));
    return modal(createAgentModal(await createAgentModalOptions(api)));
  }
  if (interaction.type !== COMPONENT || !customId) return undefined;
  if (customId === "lux:account-limits") {
    const { api } = await chatAPI(discordChatInput(interaction));
    const account = await deadline(
      api.request<AccountLimits>("/account"),
      "Your limits could not load in time. Press Limits again.",
    );
    return modal(discordModal("limits", undefined, undefined, account));
  }
  const [prefix, action, target, rawIndex, ...extra] = customId.split(":");
  const values = interaction.data?.values || [];
  const selected =
    action === "select-settings" ? selectedSettingsSection(values) : action;
  const section =
    selected === "select-rule"
      ? "rule"
      : formSections.find((item) => item === selected);
  if (
    !(
      action === "create" ||
      action === "find-runs" ||
      action === "message" ||
      section
    )
  )
    return undefined;
  ensure(prefix === "lux" && !extra.length, "Invalid form control.");
  if (action !== "create" && action !== "find-runs") z.uuid().parse(target);
  const index =
    action === "select-rule"
      ? z.coerce
          .number()
          .int()
          .min(0)
          .max(99)
          .parse(z.array(z.string()).length(1).parse(values)[0])
      : rawIndex === undefined
        ? 0
        : z.coerce.number().int().min(0).max(99).parse(rawIndex);
  if (!section && action !== "create")
    return modal(
      discordModal(action as "message" | "find-runs", target || undefined),
    );
  const { api } = await chatAPI(discordChatInput(interaction));
  if (!section)
    return modal(createAgentModal(await createAgentModalOptions(api)));
  const loaded = await deadline(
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
    "The agent could not load in time. Open Edit again.",
  );
  return modal(agentForm(section, loaded.agent, index, loaded.files));
}

async function commandText(
  interaction: DiscordInteraction,
  connectionId: () => Promise<string>,
) {
  if (interaction.type === COMMAND)
    return discordSlashCommand(slashOptions(interaction));
  const customId = interaction.data?.custom_id || "";
  if (interaction.type === MODAL) {
    const fields = modalFields(interaction.data?.components);
    return [
      "lux:form-create-v2",
      "lux:form-create-v3",
      "lux:form-create-v4",
    ].includes(customId) ||
      customId.startsWith("lux:form-budget-dollars:") ||
      formSections.some((item) => customId.startsWith(`lux:form-${item}:`))
      ? agentFormCommand(customId, fields.text, fields.selections)
      : modalCommand(customId, fields.text);
  }
  const [, action, target] = customId.split(":");
  const saved =
    (action === "confirm-schedule" || action === "runs-query") && target
      ? await savedCommand(await connectionId(), target)
      : undefined;
  return componentCommand(
    customId,
    interaction.data?.values || [],
    () => saved,
  );
}

export async function answerDiscordInteraction(
  interaction: DiscordInteraction,
  later: Later,
): Promise<unknown> {
  if (interaction.type === PING) return { type: 1 };
  if (interaction.type === AUTOCOMPLETE) return autocomplete(interaction);
  const customId = interaction.data?.custom_id || "";
  if (
    interaction.type === COMMAND
      ? interaction.data?.name !== "lux"
      : !customId.startsWith("lux:")
  )
    return notice("This control is not from Lux.");
  try {
    if (interaction.type === COMPONENT && customId.startsWith("lux:chat-"))
      return await chatControl(interaction, later);
    if (interaction.type === COMPONENT && customId.startsWith("lux:alert-"))
      return await alertControl(interaction, later);
    if (interaction.type === COMPONENT)
      ensure(
        interaction.message?.author?.id === interaction.application_id,
        "Invalid Lux control.",
      );
    const form = await formFor(
      interaction,
      interaction.type === COMMAND ? subcommand(interaction)?.name : undefined,
    );
    if (form) return form;
    const input = discordChatInput(interaction);
    let account: Awaited<ReturnType<typeof chatAPI>> | undefined;
    const scoped = async () => (account ??= await chatAPI(input));
    const command = await commandText(
      interaction,
      async () => (await scoped()).connectionId,
    );
    ensure(!secretInput(command), "Keep credentials in Lux settings.");
    const parsed = parseDiscordCommand(command);
    const card =
      interaction.type === COMPONENT ||
      (interaction.type === MODAL && !!interaction.message)
        ? interaction.message?.id
        : undefined;
    const inThread =
      !!interaction.channel && THREAD_TYPES.has(interaction.channel.type);
    if (directDiscordCommand(command)) {
      const inPlace =
        interaction.type === COMPONENT &&
        ["default-model", "default-model-draft"].includes(parsed.name);
      return deferred(
        interaction,
        later,
        inPlace ? "update" : "private",
        async () => ({
          result: await executeDiscordCommand(
            (await scoped()).api,
            parsed,
            interaction.id,
          ),
          receipt: `direct-${interaction.id}`,
        }),
      );
    }
    if (previewDiscordCommand(command, interaction.type === COMMAND))
      return deferred(interaction, later, "private", async () => ({
        result: previewResult(
          await prepareChatRun({ ...input, text: command }),
          interaction.id,
        ),
        receipt: `chat-${interaction.id}`,
      }));
    const source = card && editsCard(command, inThread) ? card : undefined;
    // Two presses of the same start control reuse one request.
    const requestId =
      source && /^(start|confirm-fix|apply-schedule) /.test(command)
        ? createHash("sha256")
            .update(`${source}:${command}`)
            .digest("hex")
            .slice(0, 40)
        : interaction.id;
    return deferred(
      interaction,
      later,
      source ? "update" : "reply",
      async () => {
        const { api, connectionId } = await scoped();
        const result = await executeDiscordCommand(api, parsed, requestId);
        // The Start button needs this press's own ID, not the shared request ID.
        if (result.card?.kind === "chat-preview")
          result.card.messageId = interaction.id;
        if (parsed.name === "save-form" || parsed.name === "runs-search")
          await saveCommand(connectionId, requestId, command);
        return { result, receipt: `out-${interaction.id}` };
      },
    );
  } catch (error) {
    if (!(error instanceof LuxRequestError || error instanceof UserError))
      if (!(error instanceof z.ZodError))
        log.error("Discord interaction failed", error);
    return notice(failureText(error, "The control could not be processed."));
  }
}
