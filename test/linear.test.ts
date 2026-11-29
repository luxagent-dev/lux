import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { linearAuthorization, linearOAuthState } from "../src/linear.ts";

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
