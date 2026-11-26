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

// Connected chat surfaces call the same scoped API as external clients. Never
// create a second implementation of admission, run controls or finding policy.
export async function executeChatCommand(input: ChatRunInput) {
  const { owner, connectionId } = await chatAccount(input);
  ensure(
    !secretInput(input.text || ""),
    "Keep credentials out of shared chat. Use Lux settings or the authenticated CLI.",
  );
  const access = {
    id: `chat:${input.kind}:${connectionId}`,
    owner,
    scopes: ["read", "write", "run", "cleanup"],
  };
  const id = createHash("sha256")
    .update(JSON.stringify([input.kind, connectionId, input.messageId]))
    .digest("hex");
  return executeDiscordCommand(
    {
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
          body: body === undefined ? undefined : JSON.stringify(body),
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
    parseDiscordCommand(input.text || ""),
    id,
  );
}
