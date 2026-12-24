// Wrong workflow, source, token purpose, or request must make no Discord calls.
// Provider failure stays failed; a successful response contains no credentials.
import test from "node:test";
import assert from "node:assert/strict";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { verifyReleaseIdentity } from "../src/release-migrations.ts";
import { releaseDiscord } from "../src/release-discord.ts";
import { configureDiscordApplication } from "../src/discord-application.ts";

test("only the current production workflow configures Discord with server-held credentials", async () => {
  const sha = "a".repeat(40),
    application = "900000000000000001",
    guild = "222222222222222222";
  const pair = await generateKeyPair("RS256");
  const keys = createLocalJWKSet({
    keys: [{ ...(await exportJWK(pair.publicKey)), kid: "fixture" }],
  });
  const sign = (purpose = "release-discord", changes = {}) =>
    new SignJWT({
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
      ...changes,
    })
      .setProtectedHeader({ alg: "RS256", kid: "fixture" })
      .setIssuedAt()
      .setIssuer("https://token.actions.githubusercontent.com")
      .setAudience(`https://luxagent.dev/${purpose}/${sha}`)
      .setSubject("repo:luxagent-dev/lux:environment:Production")
      .setExpirationTime("5m")
      .sign(pair.privateKey);
  const calls: any[] = [];
  let fail = false;
  const deps = {
    verify: (token: string, source: string) =>
      verifyReleaseIdentity(token, source, keys, "release-discord"),
    configure: () =>
      configureDiscordApplication(
        {
          origin: "https://luxagent.dev",
          application,
          token: "server-held-secret",
          guilds: [guild],
        },
        async (url, options) => {
          assert.equal(
            options?.headers &&
              (options.headers as Record<string, string>).authorization,
            "Bot server-held-secret",
          );
          calls.push({
            url: String(url),
            method: options?.method,
            body: JSON.parse(String(options?.body)),
          });
          return Response.json({}, { status: fail ? 503 : 200 });
        },
      ),
  };
  const request = (token: string, source = sha) =>
    new Request("https://luxagent.dev/api/release/discord", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ sha: source }),
    });
  for (const token of [
    await sign("release-migrations"),
    await sign("release-discord", { ref: "refs/heads/dev" }),
    "forged",
  ])
    assert.equal((await releaseDiscord(request(token), sha, deps)).status, 401);
  const token = await sign();
  assert.equal(
    (await releaseDiscord(request(token, "b".repeat(40)), sha, deps)).status,
    409,
  );
  assert.equal(calls.length, 0);
  fail = true;
  assert.equal((await releaseDiscord(request(token), sha, deps)).status, 503);
  calls.length = 0;
  fail = false;
  const response = await releaseDiscord(request(token), sha, deps);
  assert.equal(response.status, 200);
  const receipt = await response.json();
  assert.equal(receipt.passed, true);
  assert.equal(receipt.configured, true);
  assert.equal(receipt.applicationId, application);
  assert.equal(receipt.runId, "123");
  assert.equal(receipt.sha, sha);
  assert.equal(calls.length, 3);
  assert.equal(
    calls[0].body.interactions_endpoint_url,
    "https://luxagent.dev/api/integrations/discord/interactions",
  );
  assert.equal(calls[1].body[0].name, "lux");
  assert.deepEqual(calls[2].body, []);
  assert(!JSON.stringify(receipt).includes("server-held-secret"));
});
