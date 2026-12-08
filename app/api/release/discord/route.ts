import { releaseDiscord } from "../../../../src/release-discord.ts";
export const runtime = "nodejs";
export const maxDuration = 60;
export const dynamic = "force-dynamic";
export function POST(request: Request) {
  return releaseDiscord(request, process.env.LUX_BUILD_SOURCE_SHA || "");
}
