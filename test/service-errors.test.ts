import assert from "node:assert/strict";
import { test } from "node:test";
import { UserError } from "../src/domain.ts";
import { failure } from "../src/hosted-api.ts";
import { enqueue, hostedServiceCheck } from "../src/hosted-runs.ts";
import type { PostgresStore } from "../src/postgres.ts";

test("hosted setup details stay in logs and unavailable runs remain blocked", async (t) => {
  const log = t.mock.method(console, "error", () => {});
  const secret = process.env.CLERK_WEBHOOK_SIGNING_SECRET;
  delete process.env.CLERK_WEBHOOK_SIGNING_SECRET;
  try {
    const check = hostedServiceCheck();
    assert.deepEqual(check, {
      label: "Agent availability",
      status: "fail",
      detail: "Lux cannot start agents right now. Please try again later.",
    });
    await assert.rejects(
      enqueue({} as PostgresStore, "unused"),
      (error) =>
        error instanceof UserError &&
        error.status === 503 &&
        error.message === check.detail,
    );
    assert(
      JSON.stringify(log.mock.calls).includes("CLERK_WEBHOOK_SIGNING_SECRET"),
    );
    for (const status of [500, 503]) {
      const response = failure(
        new UserError("LUX_ENCRYPTION_KEY is not configured.", status),
      );
      assert.equal(response.status, status);
      assert.deepEqual(await response.json(), {
        error: "Lux is temporarily unavailable. Please try again later.",
      });
    }
    assert(JSON.stringify(log.mock.calls).includes("LUX_ENCRYPTION_KEY"));
    const response = failure(
      new UserError("Your concurrent run limit is reached.", 429),
    );
    assert.equal(response.status, 429);
    assert.deepEqual(await response.json(), {
      error: "Your concurrent run limit is reached.",
    });
  } finally {
    if (secret === undefined) delete process.env.CLERK_WEBHOOK_SIGNING_SECRET;
    else process.env.CLERK_WEBHOOK_SIGNING_SECRET = secret;
  }
});
