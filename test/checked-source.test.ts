// Failure cases: GitHub reports the workflow commit instead of the checkout;
// a local run without a CI source must not claim a checked release identity.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { checkedSourceSha } from "../scripts/checked-source.mjs";

test("checked worker identity comes from the checkout, not the workflow ref", () => {
  const before = process.env.GITHUB_SHA;
  try {
    process.env.GITHUB_SHA = "0".repeat(40);
    assert.equal(
      checkedSourceSha(),
      execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    );
    delete process.env.GITHUB_SHA;
    assert.equal(checkedSourceSha(), null);
  } finally {
    if (before === undefined) delete process.env.GITHUB_SHA;
    else process.env.GITHUB_SHA = before;
  }
});
