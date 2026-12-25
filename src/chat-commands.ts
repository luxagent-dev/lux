import { PostgresStore } from "./postgres.ts";
import { workspaceAutomationAccess } from "./service-accounts.ts";
import { secretInput } from "./chat-secret-input.ts";
import { createHash } from "node:crypto";
import { chatAccount } from "./chat-run.ts";
import type { ChatRunInput } from "./chat-run.ts";
import {
  executeDiscordCommand,
  parseDiscordCommand,
  LuxRequestError,
} from "./discord-commands.ts";
import { customerRequest } from "./customer-requests.ts";
import { hostedAPI } from "./hosted-api.ts";
import { appOrigin } from "./agent-oauth.ts";
import { ensure } from "./domain.ts";
import { discordSuggestions } from "./discord-suggestions.ts";
import type { SuggestionRequest } from "./discord-suggestions.ts";

// Connected chat surfaces call the same scoped API as external clients. Never
// create a second implementation of admission, run controls or finding policy.
// The scoped API of the Lux account linked to this chat user and channel.
export async function chatAPI(input: ChatRunInput) {
  const { owner, connectionId } = await chatAccount(input);
  const automation = await workspaceAutomationAccess(new PostgresStore(owner));
  const access = {
    ...automation,
    id: `chat:${input.kind}:${connectionId}`,
    owner,
    scopes: ["read", "write", "run", "cleanup"],
  };
  return {
    connectionId,
    api: {
      origin: appOrigin(),
      async request<T>(
        path: string,
        method = "GET",
        body?: unknown,
        key?: string,
        headers: Record<string, string> = {},
      ): Promise<T> {
        ensure(
          path.startsWith("/") && !path.startsWith("//"),
          "Invalid API path.",
        );
        const request = new Request(`${appOrigin()}/api/v1${path}`, {
          method,
          headers: {
            "content-type": "application/json",
            ...(key ? { "idempotency-key": key } : {}),
            ...headers,
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        const response = await customerRequest(
          request,
          access,
          (value, store) => hostedAPI(value, owner, access, store),
        );
        const data = await response.json();
        if (!response.ok)
          throw new LuxRequestError(
            response.status,
            data.error || "Lux request failed.",
          );
        return data as T;
      },
    },
  };
}

export async function executeChatCommand(input: ChatRunInput) {
  ensure(
    !secretInput(input.text || ""),
    "Keep credentials out of shared chat. Use Lux settings or the authenticated CLI.",
  );
  const { connectionId, api } = await chatAPI(input);
  const id = createHash("sha256")
    .update(JSON.stringify([input.kind, connectionId, input.messageId]))
    .digest("hex");
  return executeDiscordCommand(api, parseDiscordCommand(input.text || ""), id);
}

// Slash command suggestions for a connected user read only their linked account.
export async function chatSuggestions(
  input: ChatRunInput,
  suggestion: SuggestionRequest,
) {
  const { api } = await chatAPI(input);
  return discordSuggestions(api, suggestion);
}
