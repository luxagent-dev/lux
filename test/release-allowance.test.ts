// No saved balance, workflow retry, or malformed variable authorizes paid work.
import { test } from "node:test";
import assert from "node:assert/strict";
import { requireAcceptanceAllowance } from "../scripts/release-allowance.mjs";
test("paid acceptance requires an explicit allowance and completed recovery needs none", () => {
  for (const allowance of [
    "",
    undefined,
    "0",
    "-1",
    "9",
    "NaN",
    "Infinity",
    "10usd",
    "1e3",
  ])
    assert.throws(() => requireAcceptanceAllowance(allowance));
  assert.equal(requireAcceptanceAllowance("10"), 10);
  assert.equal(requireAcceptanceAllowance("25"), 25);
});
test("release admission names the hold before any ownership is reserved", async () => {
  const { releaseAdmission } = await import("../scripts/release-allowance.mjs");
  assert.equal(
    releaseAdmission({
      QUEUE_PRODUCTION_HOLD: "true",
      QUEUE_ACCEPTANCE_ALLOWANCE_CENTS: "10",
    }).state,
    "held",
  );
  assert.equal(releaseAdmission({}).state, "held");
  assert.equal(
    releaseAdmission({ QUEUE_ACCEPTANCE_ALLOWANCE_CENTS: "10" }).state,
    "ready",
  );
});
