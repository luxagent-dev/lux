// Failures: shallow history makes a merged fix look new, or a boundary
// commit appear to touch every file. A failed fetch or partial patch hides a bug.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { UNMERGED_FIXES } from "../src/agent-instructions.ts";

test("only a fix outside the investigated commit's history can rule out a bug", (t) => {
  const root = mkdtempSync(join(tmpdir(), "lux-branches-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const copy = join(root, "copy");
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" };
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, env, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Tester");
  git("config", "user.email", "tester@example.test");
  git("config", "uploadpack.allowFilter", "true");
  const commit = (text: string, subject: string) => {
    writeFileSync(join(root, "total"), text);
    git("add", "total");
    git("commit", "-qm", subject);
    return git("rev-parse", "HEAD");
  };
  writeFileSync(join(root, "untouched"), "unchanged");
  git("add", "untouched");
  commit("original", "start");
  git("switch", "-qc", "merged");
  const merged = commit("partial", "partial fix");
  git("switch", "-q", "main");
  git("merge", "-q", "--no-ff", "merged", "-m", "merge partial fix");
  // A depth of 20 cuts both main and the branch behind it at empty commits.
  for (let i = 0; i < 48; i++) {
    if (i === 24) git("branch", "behind");
    git("commit", "-qm", "move ahead", "--allow-empty");
  }
  git("switch", "-qc", "open", "behind");
  const fix = commit("correct", "fix total");
  git("switch", "-qc", "large", "behind");
  const large = commit("x".repeat(100_000), "large change");
  git("switch", "-q", "main");
  git(
    "clone",
    "-q",
    "--depth=1",
    "--filter=blob:none",
    "--no-checkout",
    pathToFileURL(root).href,
    copy,
  );

  const [, fetch, , log, , show] = UNMERGED_FIXES.split("\n\n");
  assert(fetch && log && show);
  // macOS ships without timeout. Keep the same Git commands under Node's deadline.
  const needsTimeout =
    process.platform === "darwin" && spawnSync("timeout", ["--version"]).error;
  const run = (command: string, file = "total") => {
    const shell = needsTimeout
      ? command.replace(/^timeout -k 1 \d+ /, "")
      : command;
    const result = spawnSync("sh", ["-c", shell.replace("FILES", file)], {
      cwd: copy,
      env,
      timeout: 12_000,
      encoding: "utf8",
    });
    assert.ifError(result.error);
    return result;
  };
  const success = (command: string, file?: string) => {
    const result = run(command, file);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };

  // A failed fetch must stop the check even when branch discovery worked.
  const fetchHead = join(copy, ".git", "FETCH_HEAD");
  mkdirSync(fetchHead);
  assert.notEqual(run(fetch).status, 0);
  rmSync(fetchHead, { recursive: true });
  success(fetch);
  assert.equal(
    git("-C", copy, "rev-parse", "--is-shallow-repository"),
    "false",
  );
  success(fetch); // A complete copy has no .git/shallow.
  const hashes = success(log)
    .split("\n")
    .map((line) => line.split(" ")[0]);
  assert.deepEqual(hashes.sort(), [fix, large].sort());
  assert.equal(success(log, "untouched"), "");
  assert.match(success(show.replace("SHA", fix)), /\+correct/);
  for (const hash of [merged, large]) {
    const result = run(show.replace("SHA", hash));
    assert.notEqual(result.status, 0);
    assert.equal(result.stdout, "");
  }
});
