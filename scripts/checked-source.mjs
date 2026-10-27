import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

export function checkedSourceSha() {
  if (!process.env.GITHUB_SHA) return null;
  // GitHub's workflow ref can differ from the checked-out merge candidate.
  const sha = execFileSync("git", ["rev-parse", "HEAD"], {
    encoding: "utf8",
    timeout: 10000,
  }).trim();
  assert.match(sha, /^[a-f0-9]{40}$/);
  return sha;
}
