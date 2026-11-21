// Temporary end-to-end fault: a dev merge may pass source checks while the full
// suite fails. The corrected batch removes this control after main stays pinned.
import test from "node:test";
import assert from "node:assert/strict";

test("scheduled validation blocks production when a dev test fails", () => {
  assert.fail("Scheduled promotion negative control.");
});
