import {
  readReleaseRequest,
  verifyReleaseIdentity,
} from "./release-migrations.ts";
import { configureDiscordApplication } from "./discord-application.ts";
import { log } from "./operational-logs.ts";

export async function releaseDiscord(
  request: Request,
  expectedSha: string,
  dependencies = {
    verify: (token: string, sha: string) =>
      verifyReleaseIdentity(token, sha, undefined, "release-discord"),
    configure: () =>
      configureDiscordApplication({ origin: "https://luxagent.dev" }),
  },
) {
  const authorized = await readReleaseRequest(
    request,
    expectedSha,
    dependencies.verify,
  );
  if (authorized instanceof Response) return authorized;
  try {
    const configured = await dependencies.configure();
    return Response.json(
      {
        passed: true,
        sha: authorized.sha,
        ...configured,
        runId: authorized.identity.run_id,
        runAttempt: authorized.identity.run_attempt,
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    log.error("release.discord.failed", { sourceSha: authorized.sha, error });
    return Response.json(
      { error: "Discord configuration failed" },
      { status: 503 },
    );
  }
}
