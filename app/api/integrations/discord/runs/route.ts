import {
  chatSuggestions,
  executeChatCommand,
} from "../../../../../src/chat-commands";
import { suggestionRequestSchema } from "../../../../../src/discord-suggestions";
import * as z from "zod";
import { verifyDiscordRequest } from "../../../../../src/discord-action-request";
import { prepareChatRun, startChatRun } from "../../../../../src/chat-run";
import { failure } from "../../../../../src/hosted-api";
import { authenticateCustomer } from "../../../../../src/customer-access";
import { ensure } from "../../../../../src/domain";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const input = z
  .object({
    kind: z.literal("discord"),
    userId: z.string().regex(/^\d{15,22}$/),
    workspaceId: z.string().regex(/^\d{15,22}$/),
    channelId: z.string().regex(/^\d{15,22}$/),
    messageId: z.string().regex(/^\d{15,22}$/),
    mode: z.enum(["preview", "start", "command", "suggest"]),
    text: z.string().min(1).max(12000).optional(),
    agentId: z.uuid().optional(),
    revision: z
      .string()
      .regex(/^[a-f0-9]{12}$/)
      .optional(),
    suggestion: suggestionRequestSchema.optional(),
  })
  .strict();

export async function POST(request: Request) {
  try {
    const command = input.parse(await verifyDiscordRequest(request, 32768));
    const access = request.headers.has("authorization")
      ? await authenticateCustomer(request)
      : undefined;
    if (command.mode === "suggest") {
      ensure(command.suggestion, "Choose an option to suggest.");
      return Response.json({
        choices: await chatSuggestions(command, command.suggestion),
      });
    }
    if (command.mode === "command") {
      ensure(command.text, "Enter a command.");
      return Response.json(await executeChatCommand(command));
    }
    if (access)
      ensure(
        access.scopes.includes("run"),
        "The Discord bot needs run permission.",
        403,
      );
    if (command.mode === "preview") {
      ensure(command.text || command.agentId, "Enter a request.");
      return Response.json(
        await prepareChatRun(command, access?.owner, command.agentId),
      );
    }
    return Response.json(
      await startChatRun(
        command,
        access?.owner,
        command.agentId,
        command.revision,
      ),
    );
  } catch (error) {
    return failure(error);
  }
}
