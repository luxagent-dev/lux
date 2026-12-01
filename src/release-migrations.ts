import assert from "node:assert/strict";
import { join } from "node:path";
import { createRemoteJWKSet, jwtVerify } from "jose";
import type { JWTVerifyGetKey } from "jose";
import { database } from "./postgres.ts";
import { applyDatabaseMigrations } from "./database-migrations.ts";
import { SCHEMA_VERSION } from "./schema.ts";
import { log } from "./operational-logs.ts";

const issuer = "https://token.actions.githubusercontent.com";
const githubKeys = createRemoteJWKSet(new URL(`${issuer}/.well-known/jwks`), {
  timeoutDuration: 5000,
});
export async function verifyReleaseIdentity(
  token: string,
  sha: string,
  keys: JWTVerifyGetKey = githubKeys,
) {
  const { payload } = await jwtVerify(token, keys, {
    issuer,
    audience: `https://luxagent.dev/release-migrations/${sha}`,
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
    repository: "gholtzap/lux",
    repository_id: "1366859612",
    repository_owner_id: "100532011",
    workflow_ref:
      "gholtzap/lux/.github/workflows/queue-release.yml@refs/heads/main",
    ref: "refs/heads/main",
    environment: "Production",
    event_name: "workflow_dispatch",
  }))
    assert.equal(payload[claim], expected);
  assert(
    [
      "repo:gholtzap/lux:environment:Production",
      "repo:gholtzap@100532011/lux@1366859612:environment:Production",
    ].includes(payload.sub || ""),
  );
  assert.match(String(payload.run_id), /^\d+$/);
  assert.match(String(payload.run_attempt), /^[1-9]\d*$/);
  return payload;
}
async function applyProductionMigrations() {
  const client = await database().connect();
  try {
    await client.query("SELECT pg_advisory_lock(hashtextextended($1,0))", [
      "lux-production-migrations",
    ]);
    await applyDatabaseMigrations(client, join(process.cwd(), "migrations"));
  } finally {
    // Closing this short-lived connection also releases its session lock on failure.
    client.release(true);
  }
}
export async function releaseMigration(
  request: Request,
  expectedSha: string,
  dependencies = {
    verify: verifyReleaseIdentity,
    apply: applyProductionMigrations,
  },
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
    identity = await dependencies.verify(authorization.slice(7), sha);
  } catch {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }
  try {
    await dependencies.apply();
    return Response.json(
      {
        passed: true,
        sha,
        schemaVersion: SCHEMA_VERSION,
        runId: identity.run_id,
        runAttempt: identity.run_attempt,
        completedAt: new Date().toISOString(),
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    log.error("release.migration.failed", { sourceSha: sha, error });
    return Response.json(
      { error: "Release migration failed" },
      { status: 503 },
    );
  }
}
