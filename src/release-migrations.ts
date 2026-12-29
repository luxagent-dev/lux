import assert from "node:assert/strict";
import { join } from "node:path";
import { createRemoteJWKSet, jwtVerify } from "jose";
import type { JWTVerifyGetKey } from "jose";
import { migrationDatabase } from "./postgres.ts";
import { withDatabaseClient } from "./database-client.ts";
import { applyDatabaseMigrations } from "./database-migrations.ts";
import { SCHEMA_VERSION } from "./schema.ts";
import { owner, ownerId, repository, repositoryId } from "./repository.ts";
import { log } from "./operational-logs.ts";
import { saveSourceLines } from "./ci-runs.ts";
import { checkEvidenceStorage } from "./evidence-storage-check.ts";

const issuer = "https://token.actions.githubusercontent.com";
const githubKeys = createRemoteJWKSet(new URL(`${issuer}/.well-known/jwks`), {
  timeoutDuration: 5000,
});
export async function verifyReleaseIdentity(
  token: string,
  sha: string,
  keys: JWTVerifyGetKey = githubKeys,
  purpose: "release-migrations" | "release-discord" = "release-migrations",
) {
  const { payload } = await jwtVerify(token, keys, {
    issuer,
    audience: `https://luxagent.dev/${purpose}/${sha}`,
    algorithms: ["RS256"],
    maxTokenAge: "10m",
    clockTolerance: 5,
    requiredClaims: [
      "exp",
      "iat",
      "sub",
      "repository",
      "repository_id",
      "repository_owner_id",
      "workflow_ref",
      "ref",
      "environment",
      "event_name",
      "run_id",
      "run_attempt",
    ],
  });
  for (const [claim, expected] of Object.entries({
    repository,
    repository_id: repositoryId,
    repository_owner_id: ownerId,
    workflow_ref: `${repository}/.github/workflows/queue-release.yml@refs/heads/main`,
    ref: "refs/heads/main",
    environment: "Production",
    event_name: "workflow_dispatch",
  }))
    assert.equal(payload[claim], expected);
  assert(
    [
      `repo:${repository}:environment:Production`,
      `repo:${owner}@${ownerId}/lux@${repositoryId}:environment:Production`,
    ].includes(payload.sub || ""),
  );
  assert.match(String(payload.run_id), /^\d+$/);
  assert.match(String(payload.run_attempt), /^[1-9]\d*$/);
  return payload;
}
export async function readReleaseRequest(
  request: Request,
  expectedSha: string,
  verify: typeof verifyReleaseIdentity = verifyReleaseIdentity,
) {
  const authorization = request.headers.get("authorization") || "";
  if (!authorization.startsWith("Bearer ") || authorization.length > 8192)
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  if (Number(request.headers.get("content-length")) > 1024)
    return Response.json({ error: "Request too large" }, { status: 413 });
  const text = await request.text();
  if (text.length > 1024)
    return Response.json({ error: "Request too large" }, { status: 413 });
  let sha: unknown;
  try {
    sha = JSON.parse(text).sha;
  } catch {
    return Response.json({ error: "Invalid request" }, { status: 400 });
  }
  if (
    typeof sha !== "string" ||
    !/^[a-f0-9]{40}$/.test(sha) ||
    sha !== expectedSha
  )
    return Response.json(
      { error: "Deployment source mismatch" },
      { status: 409 },
    );
  let identity;
  try {
    identity = await verify(authorization.slice(7), sha);
  } catch {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }
  return { sha, identity };
}
async function applyProductionMigrations() {
  return withDatabaseClient(
    migrationDatabase(),
    (client) =>
      applyDatabaseMigrations(client, join(process.cwd(), "migrations")),
    { close: true },
  );
}
// The build counts its own lines; see scripts/source-lines.mjs.
async function saveReleaseLines(sha: string) {
  const lines = Number(process.env.LUX_BUILD_SOURCE_LINES);
  if (!(lines > 0)) return;
  await withDatabaseClient(
    migrationDatabase(),
    (client) => saveSourceLines(client, sha, lines),
    { close: true },
  );
}
export async function releaseMigration(
  request: Request,
  expectedSha: string,
  dependencies = {
    verify: verifyReleaseIdentity,
    apply: applyProductionMigrations,
    checkStorage: checkEvidenceStorage,
    saveLines: saveReleaseLines,
  },
) {
  const authorized = await readReleaseRequest(
    request,
    expectedSha,
    dependencies.verify,
  );
  if (authorized instanceof Response) return authorized;
  const { sha, identity } = authorized;
  let stage = "storage";
  try {
    const storage = await dependencies.checkStorage();
    stage = "migration";
    const migration = await dependencies.apply();
    // Only the CI page needs the line count, so it never stops a release.
    await dependencies
      .saveLines(sha)
      .catch((error) =>
        log.warn("release.source_lines.failed", { sourceSha: sha, error }),
      );
    return Response.json(
      {
        passed: true,
        sha,
        schemaVersion: SCHEMA_VERSION,
        // Kept in the 90-day release receipt: where to restore the database to.
        migration,
        storage,
        runId: identity.run_id,
        runAttempt: identity.run_attempt,
        completedAt: new Date().toISOString(),
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    log.error(`release.${stage}.failed`, { sourceSha: sha, error });
    return Response.json(
      {
        error:
          stage === "storage"
            ? "Release storage check failed"
            : "Release migration failed",
      },
      { status: 503 },
    );
  }
}
