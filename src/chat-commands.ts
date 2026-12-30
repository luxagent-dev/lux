import { messageLinks } from "./message-links.ts";
import { secretInput } from "./chat-secret-input.ts";
import { createHash } from "node:crypto";
import { withChatRequest } from "./chat-run.ts";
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
  const connectionId = await withChatRequest(
    input,
    new Request(`${appOrigin()}/api/v1/agents`),
    async (_store, _access, id) => id,
  );
  return {
    connectionId,
    api: {
      origin: appOrigin(),
      links: (ids: string[]) =>
        withChatRequest(
          input,
          new Request(appOrigin() + "/api/v1/agents"),
          (store) => messageLinks(appOrigin(), input.kind, store, ids),
          { expectedConnectionId: connectionId },
        ),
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
        const response = await withChatRequest(
          input,
          request,
          (store, access) =>
            customerRequest(
              request,
              access,
              (value, shared) => hostedAPI(value, store.owner, access, shared),
              store,
            ),
          { expectedConnectionId: connectionId },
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
