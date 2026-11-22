import { parseDiscordAction } from "../../../../../src/discord-action-request";
import { startChatFix } from "../../../../../src/chat-fix-action";
import { failure } from "../../../../../src/hosted-api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function POST(request: Request) {
  try {
    return Response.json({
      link: await startChatFix(await parseDiscordAction(request), true),
    });
  } catch (error) {
    return failure(error);
  }
}
