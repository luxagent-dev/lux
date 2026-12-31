import {
  ConnectionRestart,
  connectionReturn,
} from "../src/integration-workspace.ts";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import {
  createLinearIssue,
  linearAuthorization,
  linearOAuthState,
} from "../src/linear.ts";
import type { PostgresStore } from "../src/postgres.ts";
import { seal } from "../src/secrets.ts";

test("Linear OAuth binds the callback to the signed-in account and state", () => {
  process.env.APP_ORIGIN = "https://luxagent.dev";
  process.env.LINEAR_CLIENT_ID = "test-client";
  process.env.LUX_ENCRYPTION_KEY = randomBytes(32).toString("base64");
  const actor = "clerk:user_test";
  const findingId = "11111111-1111-4111-8111-111111111111";
  const { url, cookie } = linearAuthorization(actor, findingId, actor);
  assert.equal(
    connectionReturn("linear", new URL(url).searchParams.get("state"))
      ?.findingId,
    findingId,
  );
  const params = new URL(url).searchParams;
  assert.equal(params.get("scope"), "read,write");
  assert.equal(params.get("code_challenge_method"), "S256");
  assert.equal(
    linearOAuthState(cookie, "clerk:user_test", params.get("state")!, actor)
      .findingId,
    findingId,
  );
  assert.throws(() => linearAuthorization(actor, "bad-finding", actor));
  assert.throws(() =>
    linearOAuthState(cookie, "clerk:user_other", params.get("state")!, actor),
  );
  assert.throws(() => linearOAuthState(cookie, actor, "wrong", actor));
  assert.throws(() =>
    linearOAuthState("bad", "clerk:user_test", params.get("state")!, actor),
  );
});

test("Linear can start again when the connection cannot finish", async () => {
  process.env.APP_ORIGIN = "https://lux.example";
  process.env.LINEAR_CLIENT_ID = "test-client";
  process.env.LUX_ENCRYPTION_KEY = randomBytes(32).toString("base64");
  const { seal } = await import("../src/secrets.ts");
  const owner = "workspace:" + crypto.randomUUID();
  const actor = "clerk:first";
  const { cookie, url } = linearAuthorization(owner, undefined, actor);
  const state = new URL(url).searchParams.get("state")!;
  assert.ok(linearOAuthState(cookie, owner, state, actor).verifier);
  assert.throws(
    () => linearOAuthState(cookie, owner, state, "clerk:second"),
    /Start again/,
  );
  const second = linearAuthorization(owner, undefined, actor);
  const expired = seal(
    JSON.stringify({
      owner,
      actor,
      state,
      verifier: "test",
      expires: Date.now() - 1,
    }),
    "linear-oauth-state",
  );
  for (const stale of [second.cookie, expired, undefined]) {
    assert.throws(
      () => linearOAuthState(stale, owner, state, actor),
      ConnectionRestart,
    );
  }
  assert.ok(
    linearOAuthState(
      second.cookie,
      owner,
      new URL(second.url).searchParams.get("state")!,
      actor,
    ).verifier,
  );
  const old = seal(
    JSON.stringify({
      owner,
      state,
      verifier: "test",
      expires: Date.now() + 60000,
    }),
    "linear-oauth-state",
  );
  assert.throws(
    () => linearOAuthState(old, owner, state, actor),
    /Start again/,
  );
});

test("a restart restores only a valid record from the original attempt", async () => {
  process.env.LUX_ENCRYPTION_KEY = randomBytes(32).toString("base64");
  const { connectionDestination, connectionState } =
    await import("../src/integration-workspace.ts");
  for (const [provider, kind] of [
    ["github", "agent"],
    ["linear", "finding"],
  ] as const) {
    const id = crypto.randomUUID();
    const destination = () =>
      new URL("https://lux.example/?" + provider + "=restart#agents");
    const read = (record: string) =>
      connectionReturn(
        provider,
        connectionState(
          provider,
          "person",
          "person",
          kind === "agent" ? { agentId: record } : { findingId: record },
        ),
      );
    assert.equal(
      connectionDestination(destination(), "personal", read(id)).hash,
      "#" + kind + "/" + id,
    );
    assert.equal(read("bad-id"), undefined);
    assert.equal(
      connectionDestination(destination(), "personal", read("bad-id")).hash,
      "",
    );
  }
});

test("Linear recovery uses and verifies the destination team before linking", async (t) => {
  process.env.APP_ORIGIN = "https://lux.example";
  process.env.LUX_ENCRYPTION_KEY = randomBytes(32).toString("base64");
  const owner = "workspace:linear-test";
  const findingId = "11111111-1111-4111-8111-111111111111";
  const teamId = "22222222-2222-4222-8222-222222222222";
  const otherTeam = "33333333-3333-4333-8333-333333333333";
  const issue = (team: string, identifier: string) => ({
    id: team,
    identifier,
    title: "Fixture issue",
    url: `https://linear.app/testing/issue/${identifier}`,
    team: { id: team },
  });
  let searches = 0;
  let allowRecovery = false;
  let linked: unknown[] | undefined;
  const filters: unknown[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: string, init: RequestInit) => {
      const { query, variables } = JSON.parse(String(init.body));
      if (query.includes("teams(")) {
        return Response.json({
          data: {
            teams: { nodes: [{ id: teamId, name: "Support", key: "SUP" }] },
          },
        });
      }
      assert.match(query, /issues\(/);
      filters.push(variables?.filter?.team);
      // Even if the provider returns an out-of-team result, it cannot be linked.
      const candidate =
        allowRecovery && searches++ > 0
          ? issue(teamId, "SUP-1")
          : issue(otherTeam, "OTHER-1");
      return Response.json({ data: { issues: { nodes: [candidate] } } });
    },
  );
  const store = {
    owner,
    get: async () => ({ id: findingId, status: "confirmed" }),
    transaction: async (work: () => Promise<unknown>) => work(),
    query: async (sql: string, values: unknown[]) => {
      if (sql.includes("AS taken"))
        return { rows: [{ revision: null, taken: false }] };
      if (sql.includes("SELECT access_box"))
        return {
          rows: [
            {
              access_box: seal("fake", `${owner}:linear:access`),
              expires_at: new Date(Date.now() + 3600000),
            },
          ],
        };
      if (sql.startsWith("INSERT INTO lux_linear_links")) linked = values;
      if (sql.includes("SELECT issue_id") && linked)
        return {
          rows: [
            {
              issue_id: linked[2],
              issue_identifier: linked[3],
              issue_url: linked[4],
            },
          ],
        };
      return { rows: [], rowCount: 0 };
    },
  } as unknown as PostgresStore;

  await assert.rejects(
    createLinearIssue(store, findingId, { teamId }, teamId),
    /ask the findings queue owner to link it/,
  );
  assert.equal(linked, undefined);
  allowRecovery = true;
  const recovered = await createLinearIssue(
    store,
    findingId,
    { teamId },
    teamId,
  );
  assert.equal(recovered?.identifier, "SUP-1");
  assert.deepEqual(
    filters,
    Array.from({ length: 4 }, () => ({ id: { eq: teamId } })),
  );
});
