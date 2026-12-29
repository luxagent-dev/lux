import {
  ConnectionRestart,
  connectionReturn,
} from "../src/integration-workspace.ts";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { linearAuthorization, linearOAuthState } from "../src/linear.ts";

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
        connectionState(provider, "person", "person", "", record),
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
