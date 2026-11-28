import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import {
  linearAuthorization,
  linearOAuthState,
  createLinearIssue,
  disconnectLinear,
} from "../src/linear.ts";
import { seal } from "../src/secrets.ts";
import type { PostgresStore } from "../src/postgres.ts";

test("Linear OAuth binds the callback to the signed-in account and state", () => {
  process.env.APP_ORIGIN = "https://luxagent.dev";
  process.env.LINEAR_CLIENT_ID = "test-client";
  process.env.LUX_ENCRYPTION_KEY = randomBytes(32).toString("base64");
  const findingId = "11111111-1111-4111-8111-111111111111";
  const { url, cookie } = linearAuthorization("clerk:user_test", findingId);
  const params = new URL(url).searchParams;
  assert.equal(params.get("scope"), "read,issues:create");
  assert.equal(params.get("code_challenge_method"), "S256");
  assert.equal(
    linearOAuthState(cookie, "clerk:user_test", params.get("state")!).findingId,
    findingId,
  );
  assert.throws(() => linearAuthorization("clerk:user_test", "bad-finding"));
  assert.throws(() =>
    linearOAuthState(cookie, "clerk:user_other", params.get("state")!),
  );
  assert.throws(() => linearOAuthState(cookie, "clerk:user_test", "wrong"));
  assert.throws(() =>
    linearOAuthState("bad", "clerk:user_test", params.get("state")!),
  );
});

test("Disconnect revokes both tokens before removing the local connection", async () => {
  process.env.LUX_ENCRYPTION_KEY = randomBytes(32).toString("base64");
  const owner = "clerk:user_test";
  const revoked: string[] = [];
  let removed = false;
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async (_url, options) => {
    revoked.push(new URLSearchParams(String(options?.body)).get("token")!);
    assert.equal(removed, false);
    return new Response(null, { status: 200 });
  };
  const store = {
    owner,
    transaction: async (run: () => Promise<unknown>) => run(),
    query: async (sql: string) => {
      if (sql.includes("FROM lux_openai_keys"))
        return { rows: [], rowCount: 0 };
      if (sql.startsWith("SELECT access_box"))
        return {
          rows: [
            {
              access_box: seal("access-test", `${owner}:linear:access`),
              refresh_box: seal("refresh-test", `${owner}:linear:refresh`),
            },
          ],
        };
      if (sql.startsWith("DELETE FROM lux_linear_connections")) {
        removed = true;
        return { rows: [] };
      }
      throw new Error(`Unexpected query: ${sql}`);
    },
  } as unknown as PostgresStore;
  try {
    assert.deepEqual(await disconnectLinear(store), { connected: false });
    assert.deepEqual(revoked.sort(), ["access-test", "refresh-test"]);
    assert.equal(removed, true);
  } finally {
    globalThis.fetch = oldFetch;
  }
});

test("Linear issue creation recovers an existing remote issue and saves one link", async () => {
  process.env.APP_ORIGIN = "https://luxagent.dev";
  process.env.LUX_ENCRYPTION_KEY = randomBytes(32).toString("base64");
  const findingId = "11111111-1111-4111-8111-111111111111";
  const issueId = "22222222-2222-4222-8222-222222222222";
  const teamId = "33333333-3333-4333-8333-333333333333";
  const remoteIssue = {
    id: issueId,
    identifier: "MYW-1",
    title: "Test finding",
    url: "https://linear.app/myworkspace9823/issue/MYW-1",
  };
  let saved: typeof remoteIssue | undefined;
  let calls = 0;
  let recover = true;
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async (_url, options) => {
    calls++;
    const body = JSON.parse(String(options?.body));
    if (body.query.includes("issueCreate")) {
      assert.equal(recover, false);
      assert.match(
        body.variables.input.description,
        /Surface: https:\/\/example.com\/path/,
      );
      assert.doesNotMatch(body.variables.input.description, /secret=hidden/);
      return Response.json({
        data: { issueCreate: { success: true, issue: remoteIssue } },
      });
    }
    assert.match(body.query, /description: \{ contains: \$marker \}/);
    assert.equal(
      body.variables.marker,
      `https://luxagent.dev/#finding/${findingId}`,
    );
    return Response.json({
      data: { issues: { nodes: recover ? [remoteIssue] : [] } },
    });
  };
  const store = {
    owner: "clerk:user_test",
    transaction: async (run: () => Promise<unknown>) => run(),
    get: async () => ({
      id: findingId,
      status: "confirmed",
      title: "Test finding",
      surface: "https://example.com/path?secret=hidden",
      expected: "Expected",
      actual: "Actual",
      steps: "Steps",
    }),
    query: async (sql: string) => {
      if (sql.includes("FROM lux_openai_keys"))
        return { rows: [], rowCount: 0 };
      if (sql.includes("FROM lux_linear_links"))
        return {
          rows: saved
            ? [
                {
                  issue_id: saved.id,
                  issue_identifier: saved.identifier,
                  issue_url: saved.url,
                },
              ]
            : [],
        };
      if (sql.includes("FROM lux_linear_connections"))
        return {
          rows: [
            {
              access_box: seal("token", "clerk:user_test:linear:access"),
              expires_at: new Date(Date.now() + 3600000),
            },
          ],
        };
      if (sql.includes("INSERT INTO lux_linear_links")) {
        saved = remoteIssue;
        return { rows: [] };
      }
      throw new Error(`Unexpected query: ${sql}`);
    },
  } as unknown as PostgresStore;
  try {
    assert.deepEqual(await createLinearIssue(store, findingId, { teamId }), {
      id: issueId,
      identifier: "MYW-1",
      url: remoteIssue.url,
    });
    assert.deepEqual(await createLinearIssue(store, findingId, { teamId }), {
      id: issueId,
      identifier: "MYW-1",
      url: remoteIssue.url,
    });
    assert.equal(calls, 1);
    saved = undefined;
    calls = 0;
    recover = false;
    await createLinearIssue(store, findingId, { teamId });
    assert.equal(calls, 2);
    await createLinearIssue(store, findingId, { teamId });
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = oldFetch;
  }
});
