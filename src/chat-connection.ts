import { log } from "./operational-logs.ts";
import { randomBytes } from "node:crypto";
import * as z from "zod";
import { appOrigin } from "./agent-oauth.ts";
import { ensure, UserError } from "./domain.ts";
import {
  removeDiscordWebhookUrl,
  saveConnectedWebhook,
} from "./outgoing-webhook.ts";
import type { PostgresStore } from "./postgres.ts";
import { seal, unseal } from "./secrets.ts";

export const chatKind = z.enum(["slack", "discord"]);
export type ChatKind = z.infer<typeof chatKind>;
export const chatChoice = z.enum(["channel", "me"]);
type Choice = z.infer<typeof chatChoice>;

const oauthState = z.object({
  owner: z.string(),
  actor: z.string(),
  kind: chatKind,
  choice: chatChoice,
  agentId: z.string().uuid().optional(),
  state: z.string(),
  expires: z.number(),
});

function client(kind: ChatKind) {
  const id =
    process.env[
      kind === "slack" ? "SLACK_CLIENT_ID" : "DISCORD_APPLICATION_ID"
    ];
  const secret =
    process.env[
      kind === "slack" ? "SLACK_CLIENT_SECRET" : "DISCORD_CLIENT_SECRET"
    ];
  ensure(
    id && secret,
    `${kind === "slack" ? "Slack" : "Discord"} connection is not available yet.`,
    503,
  );
  return { id, secret };
}

function callback(kind: ChatKind) {
  return `${appOrigin()}/api/integrations/notifications/${kind}/callback`;
}

export function chatAuthorization(
  owner: string,
  kind: ChatKind,
  choice: Choice,
  agentId?: string,
  actor = owner,
) {
  if (agentId)
    ensure(z.string().uuid().safeParse(agentId).success, "Invalid agent.");
  const { id } = client(kind);
  const state = randomBytes(32).toString("base64url");
  const url = new URL(
    kind === "slack"
      ? "https://slack.com/oauth/v2/authorize"
      : "https://discord.com/oauth2/authorize",
  );
  url.search = new URLSearchParams({
    client_id: id,
    redirect_uri: callback(kind),
    response_type: "code",
    scope:
      kind === "slack"
        ? "incoming-webhook,chat:write,channels:history,groups:history,app_mentions:read"
        : "webhook.incoming identify bot",
    ...(kind === "discord"
      ? {
          permissions: String(
            (1n << 10n) | (1n << 11n) | (1n << 16n) | (1n << 35n) | (1n << 38n),
          ),
        }
      : {}),
    state,
  }).toString();
  const cookie = seal(
    JSON.stringify({
      owner,
      actor,
      kind,
      choice,
      agentId,
      state,
      expires: Date.now() + 600000,
    }),
    "chat-oauth-state",
  );
  return { url: url.toString(), cookie };
}

export function chatOAuthState(
  cookie: string,
  owner: string,
  kind: ChatKind,
  state: string,
  actor = owner,
) {
  let decoded: unknown;
  try {
    decoded = JSON.parse(unseal(cookie, "chat-oauth-state"));
  } catch {
    throw new UserError("Connection expired. Try again.", 400);
  }
  const parsed = oauthState.safeParse(decoded);
  ensure(parsed.success, "Connection expired. Try again.");
  const value = parsed.data;
  ensure(
    value.owner === owner &&
      value.actor === actor &&
      value.kind === kind &&
      value.state === state &&
      value.expires > Date.now(),
    "Connection expired. Try again.",
  );
  return { choice: value.choice, agentId: value.agentId };
}

const slackResponse = z.object({
  ok: z.literal(true),
  access_token: z.string().min(1),
  scope: z.string(),
  team: z.object({ id: z.string(), name: z.string() }),
  authed_user: z.object({ id: z.string() }),
  incoming_webhook: z.object({
    url: z.string().url(),
    channel: z.string(),
    channel_id: z.string(),
    configuration_url: z.string().url().optional(),
  }),
});
const discordResponse = z.object({
  access_token: z.string().min(1),
  webhook: z.object({
    url: z.string().url(),
    channel_id: z.string(),
    guild_id: z.string().nullable().optional(),
  }),
});
const discordUser = z.object({ id: z.string() });

async function postToken(
  kind: ChatKind,
  body: URLSearchParams,
  send: typeof fetch,
) {
  const response = await send(
    kind === "slack"
      ? "https://slack.com/api/oauth.v2.access"
      : "https://discord.com/api/oauth2/token",
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
      signal: AbortSignal.timeout(12000),
    },
  );
  ensure(
    response.ok,
    `${kind === "slack" ? "Slack" : "Discord"} could not complete the connection.`,
    502,
  );
  return response.json() as Promise<unknown>;
}

export async function connectChat(
  store: PostgresStore,
  kind: ChatKind,
  code: string,
  choice: Choice,
  send: typeof fetch = fetch,
) {
  const { id, secret } = client(kind);
  const response = await postToken(
    kind,
    new URLSearchParams({
      client_id: id,
      client_secret: secret,
      code,
      redirect_uri: callback(kind),
      ...(kind === "discord" ? { grant_type: "authorization_code" } : {}),
    }),
    send,
  );
  if (kind === "slack") {
    const value = slackResponse.safeParse(response);
    ensure(value.success, "Slack did not return a channel webhook.", 502);
    ensure(
      [
        "incoming-webhook",
        "chat:write",
        "channels:history",
        "groups:history",
        "app_mentions:read",
      ].every((scope) => value.data.scope.split(",").includes(scope)),
      "Slack did not grant the permissions for run threads. Check the Slack app settings and reconnect.",
      502,
    );
    const hook = value.data.incoming_webhook;
    if (hook.configuration_url) {
      const url = new URL(hook.configuration_url);
      ensure(
        url.protocol === "https:" &&
          (url.hostname === "slack.com" || url.hostname.endsWith(".slack.com")),
        "Slack returned an invalid settings link.",
        502,
      );
    }
    return saveConnectedWebhook(store, kind, hook.url, {
      channelName: hook.channel,
      workspaceName: value.data.team.name,
      connectedUserId: value.data.authed_user.id,
      configurationUrl: hook.configuration_url,
      mentionMe: choice === "me",
      teamId: value.data.team.id,
      channelId: hook.channel_id,
      botToken: value.data.access_token,
    });
  }
  const value = discordResponse.safeParse(response);
  ensure(value.success, "Discord did not return a channel webhook.", 502);
  const userResponse = await send("https://discord.com/api/users/@me", {
    headers: { Authorization: `Bearer ${value.data.access_token}` },
    signal: AbortSignal.timeout(12000),
  });
  ensure(userResponse.ok, "Discord could not identify your account.", 502);
  const user = discordUser.parse(await userResponse.json());
  try {
    return await saveConnectedWebhook(store, kind, value.data.webhook.url, {
      channelName: `Channel ${value.data.webhook.channel_id}`,
      workspaceName: value.data.webhook.guild_id
        ? `Server ${value.data.webhook.guild_id}`
        : "Discord",
      connectedUserId: user.id,
      channelId: value.data.webhook.channel_id,
      guildId: value.data.webhook.guild_id || undefined,
      mentionMe: choice === "me",
    });
  } catch (error) {
    try {
      await removeDiscordWebhookUrl(value.data.webhook.url);
    } catch (error) {
      log.error("Discord could not remove an unused webhook.", error);
    }
    throw error;
  }
}
