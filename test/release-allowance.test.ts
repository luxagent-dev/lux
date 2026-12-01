// No saved balance, workflow retry, or malformed variable authorizes paid work.
import { test } from "node:test";
import assert from "node:assert/strict";
import { requireAcceptanceAllowance } from "../scripts/release-allowance.mjs";
// Failures: opting out still reserves money; a hold is ignored; historical
// paid reservations disappear; changing the setting changes an active release.
test("deployment-only admission needs no paid allowance and still honors a hold", async () => {
  const { batchReleaseAdmission, batchAcceptanceUsedMicros } =
    await import("../scripts/release-allowance.mjs");
  const state = { entries: [], release: null, deployed: null };
  const env = { QUEUE_LIVE_ACCEPTANCE_ENABLED: "false" };
  assert.equal(batchReleaseAdmission(state, env).state, "ready");
  assert.equal(
    batchReleaseAdmission(state, { ...env, QUEUE_PRODUCTION_HOLD: "true" })
      .state,
    "held",
  );
  const paid = {
    owner: "old",
    devSha: "dev",
    acceptanceReservedMicros: 250000,
  };
  assert.equal(batchAcceptanceUsedMicros({ ...state, deployed: paid }), 250000);
  assert.equal(
    batchAcceptanceUsedMicros({
      ...state,
      deployed: {
        ...paid,
        owner: "free",
        liveAcceptance: false,
        acceptanceReservedMicros: 0,
      },
    }),
    0,
  );
  assert.throws(() =>
    batchAcceptanceUsedMicros({
      ...state,
      deployed: {
        ...paid,
        liveAcceptance: false,
        acceptance: { runId: "paid" },
      },
    }),
  );
});
test("paid acceptance requires an explicit allowance and completed recovery needs none", () => {
  for (const allowance of [
    "",
    undefined,
    "0",
    "-1",
    "9",
    "10",
    "24",
    "NaN",
    "Infinity",
    "10usd",
    "1e3",
  ])
    assert.throws(() => requireAcceptanceAllowance(allowance));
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
    releaseAdmission({ QUEUE_ACCEPTANCE_ALLOWANCE_CENTS: "25" }).state,
    "ready",
  );
});
