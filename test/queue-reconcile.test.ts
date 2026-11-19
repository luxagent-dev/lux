// Failed final bookkeeping must reuse successful, source-bound receipts. It
// must reject missing cleanup, another source, or another release owner.
import test from "node:test";
import assert from "node:assert/strict";
import { validateReleaseReceipts } from "../scripts/queue-reconcile.mjs";

test("release reconciliation requires matching successful deployment and cleanup receipts", () => {
  const release = {
    owner: "123",
    sha: "a".repeat(40),
    mainSha: "b".repeat(40),
    tree: "c".repeat(40),
    integrationRunId: 10,
  };
  const receipt = {
    ...release,
    queueOwner: "123",
    checkRunId: 10,
    canonicalVerified: true,
    promoted: true,
  };
  const acceptance = {
    sha: release.sha,
    passed: true,
    cleanupComplete: true,
    recordsRemoved: true,
    chargeStable: true,
  };
  validateReleaseReceipts(release, receipt, acceptance);
  for (const patch of [
    { sha: "wrong" },
    { mainSha: "wrong" },
    { tree: "wrong" },
    { queueOwner: "wrong" },
    { checkRunId: 11 },
    { canonicalVerified: false },
    { promoted: false },
  ])
    assert.throws(() =>
      validateReleaseReceipts(release, { ...receipt, ...patch }, acceptance),
    );
  for (const patch of [
    { sha: "wrong" },
    { passed: false },
    { cleanupComplete: false },
    { recordsRemoved: false },
    { chargeStable: false },
  ])
    assert.throws(() =>
      validateReleaseReceipts(release, receipt, { ...acceptance, ...patch }),
    );
});
