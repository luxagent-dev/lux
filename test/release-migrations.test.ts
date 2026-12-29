// Failures: a forged/expired token, another repo/workflow/branch/environment,
// another artifact, or an unauthenticated request can run global migrations;
// migration errors are reported as success; a release token enters a receipt;
// a refused or failed release saves its line count; a line count that cannot be
// saved stops a release.
import test from "node:test";
import assert from "node:assert/strict";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import {
  releaseMigration,
  verifyReleaseIdentity,
} from "../src/release-migrations.ts";

test("only the production release workflow can migrate its exact staged source", async () => {
  const sha = "a".repeat(40);
  const pair = await generateKeyPair("RS256");
  const keys = createLocalJWKSet({
    keys: [{ ...(await exportJWK(pair.publicKey)), kid: "fixture" }],
  });
  const claims = {
    repository: "luxagent-dev/lux",
    repository_id: "1366859612",
    repository_owner_id: "373232872",
    workflow_ref:
      "luxagent-dev/lux/.github/workflows/queue-release.yml@refs/heads/main",
    ref: "refs/heads/main",
    environment: "Production",
    event_name: "workflow_dispatch",
    run_id: "123",
    run_attempt: "1",
  };
  const sign = (changes = {}, expires = "5m") =>
    new SignJWT({ ...claims, ...changes })
      .setProtectedHeader({ alg: "RS256", kid: "fixture" })
      .setIssuedAt()
      .setIssuer("https://token.actions.githubusercontent.com")
      .setAudience(`https://luxagent.dev/release-migrations/${sha}`)
      .setSubject(
        "repo:luxagent-dev@373232872/lux@1366859612:environment:Production",
      )
      .setExpirationTime(expires)
      .sign(pair.privateKey);
  const token = await sign();
  assert.equal((await verifyReleaseIdentity(token, sha, keys)).run_id, "123");
  for (const changed of [
    { repository: "luxagent-dev/another" },
    { repository_id: "1" },
    { repository_owner_id: "1" },
    {
      workflow_ref:
        "luxagent-dev/lux/.github/workflows/queue-integration.yml@refs/heads/main",
    },
    { ref: "refs/heads/dev" },
    { environment: "Preview" },
    { event_name: "pull_request" },
  ])
    await assert.rejects(verifyReleaseIdentity(await sign(changed), sha, keys));
  await assert.rejects(verifyReleaseIdentity(await sign({}, "-1m"), sha, keys));
  await assert.rejects(
    verifyReleaseIdentity(token.slice(0, -5) + "aaaaa", sha, keys),
  );
  await assert.rejects(verifyReleaseIdentity(token, "b".repeat(40), keys));
  let migrations = 0;
  const counted: string[] = [];
  const dependencies = {
    verify: (value: string, source: string) =>
      verifyReleaseIdentity(value, source, keys),
    apply: async () => {
      migrations++;
      return {
        applied: [45],
        restorePoint: { lsn: "0/1A2B3C4", capturedAt: "2026-12-02T00:00:00Z" },
      };
    },
    checkStorage: async () => ({ passed: true as const }),
    saveLines: async (source: string) => {
      counted.push(source);
    },
  };
  const request = (authorization = `Bearer ${token}`, source = sha) =>
    new Request("https://staged.vercel.app/api/release/migrate", {
      method: "POST",
      headers: { authorization, "Content-Type": "application/json" },
      body: JSON.stringify({ sha: source }),
    });
  assert.equal(
    (await releaseMigration(request(""), sha, dependencies)).status,
    401,
  );
  assert.equal(
    (
      await releaseMigration(
        request(`Bearer ${await sign({ ref: "refs/heads/dev" })}`),
        sha,
        dependencies,
      )
    ).status,
    401,
  );
  assert.equal(
    (
      await releaseMigration(
        request(`Bearer ${token}`, "b".repeat(40)),
        sha,
        dependencies,
      )
    ).status,
    409,
  );
  assert.equal(migrations, 0);
  assert.deepEqual(counted, []);
  const result = await releaseMigration(request(), sha, dependencies);
  assert.equal(result.status, 200);
  const receipt = await result.json();
  assert.equal(receipt.passed, true);
  assert.equal(receipt.storage.passed, true);
  assert.equal(receipt.sha, sha);
  assert.equal(receipt.runId, "123");
  // The release receipt keeps where to restore the database to.
  assert.deepEqual(receipt.migration, {
    applied: [45],
    restorePoint: { lsn: "0/1A2B3C4", capturedAt: "2026-12-02T00:00:00Z" },
  });
  assert.equal(JSON.stringify(receipt).includes(token), false);
  assert.equal(migrations, 1);
  assert.deepEqual(counted, [sha]);
  assert.equal(
    (
      await releaseMigration(request(), sha, {
        ...dependencies,
        apply: async () => {
          throw Error("Migration failed");
        },
      })
    ).status,
    503,
  );
  assert.deepEqual(counted, [sha]);
  assert.equal(
    (
      await releaseMigration(request(), sha, {
        ...dependencies,
        saveLines: async () => {
          throw Error("Database unavailable");
        },
      })
    ).status,
    200,
  );
});
