// Roll code back through the normal dev review, integration and release queue.
// No database restore, force push, production deploy, or CI bypass is performed.
// planned -> open: clean checkout, source in dev, no database/protocol changes
// open -> conflicted: preserve worktree for repair; do not publish partial work
// open -> opened: revert committed, branch pushed, draft PR opened against dev
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { repository as expectedRepository } from "../src/repository.ts";
const run = promisify(execFile);
const [mode, source, ...extra] = process.argv.slice(2);
assert(
  ["plan", "open"].includes(mode) && !extra.length,
  "Usage: node scripts/rollback.mjs plan|open <commit SHA>. Open also requires LUX_ROLLBACK_WORKTREE_ROOT outside any repository.",
);
assert.match(source || "", /^[a-f0-9]{40}$/, "Use the full source commit SHA.");
const git = async (args, cwd = process.cwd()) =>
  (await run("git", args, { cwd, timeout: 30000 })).stdout.trim();
assert.equal(
  await git(["status", "--porcelain"]),
  "",
  "Keep the source checkout clean before preparing a rollback.",
);
if (mode === "open") await git(["fetch", "origin", "dev"]);
const base = await git(["rev-parse", "origin/dev"]);
await git(["merge-base", "--is-ancestor", source, base]);
const parents = (await git(["rev-list", "--parents", "-n", "1", source]))
  .split(" ")
  .slice(1);
assert(
  parents.length >= 1 && parents.length <= 2,
  "Only ordinary or two-parent merge commits can be reverted.",
);
const files = (await git(["diff", "--name-only", parents[0], source]))
  .split("\n")
  .filter(Boolean);
assert(files.length, "The selected commit has no change.");
assert(
  !files.some(
    (file) =>
      file.startsWith("migrations/") ||
      ["src/schema.ts", "src/worker-protocol.ts"].includes(file),
  ),
  "This command cannot roll back database or protocol changes. Prepare a forward repair instead; database restores require separate downtime and recovery verification.",
);
const plan = {
  state: "planned",
  source,
  base,
  files,
  baseBranch: "dev",
  databaseRestore: false,
};
if (mode === "plan") console.log(JSON.stringify(plan, null, 2));
else {
  const root = process.env.LUX_ROLLBACK_WORKTREE_ROOT;
  assert(
    root && resolve(root) === root,
    "Set LUX_ROLLBACK_WORKTREE_ROOT to an absolute path outside any repository.",
  );
  await mkdir(root, { recursive: true });
  // Refuse nested worktrees, including this checkout. git exits nonzero outside
  // a repository; only that specific outcome permits using the destination.
  let nested = false;
  try {
    await git(["rev-parse", "--show-toplevel"], root);
    nested = true;
  } catch (error) {
    if (error.code !== 128) throw error;
  }
  assert(!nested, "The worktree root must be outside any repository.");
  const repository = (
    await run(
      "gh",
      ["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"],
      { timeout: 15000 },
    )
  ).stdout.trim();
  assert.equal(
    repository,
    expectedRepository,
    `This recovery command only supports ${expectedRepository}.`,
  );
  const branch = `rollback/${source.slice(0, 12)}-${randomUUID().slice(0, 8)}`,
    worktree = join(root, branch.replaceAll("/", "-"));
  const template = await readFile(
    new URL("../.github/pull_request_template.md", import.meta.url),
    "utf8",
  );
  await git(["worktree", "add", "-b", branch, worktree, base]);
  try {
    await git(
      [
        "revert",
        "--no-edit",
        ...(parents.length === 2 ? ["-m", "1"] : []),
        source,
      ],
      worktree,
    );
    assert(
      await git(["diff", "--name-only", `${base}..HEAD`], worktree),
      "The revert has no change.",
    );
    // Install the reviewed lockfile in this checkout; preserve pre-push checks.
    await run("bun", ["install", "--frozen-lockfile"], {
      cwd: worktree,
      timeout: 120000,
    });
    for (const check of ["lint", "format:check", "check"])
      await run("bun", ["run", check], { cwd: worktree, timeout: 120000 });
    await git(["push", "-u", "origin", branch], worktree);
    const body = join(worktree, ".git-rollback-body.txt");
    // Keep review text outside tracked source. It is removed before returning.
    await writeFile(
      body,
      template
        .replace(
          "## ELI5",
          "## ELI5\n\nThis draft proposes restoring the previous behavior. Nothing has been deployed and no data has been restored.",
        )
        .replace(
          "## What Changed",
          `## What Changed\n\nReverts ${source} through the normal dev review and release queue. Database schema and worker protocol are unchanged.`,
        )
        .replace(
          "## Review",
          "## Review\n\nDescribe the regression and complete the remaining sections before requesting review. Run the required integration checks before release.",
        ),
    );
    let pullRequest;
    try {
      pullRequest = (
        await run(
          "gh",
          [
            "pr",
            "create",
            "--repo",
            repository,
            "--base",
            "dev",
            "--head",
            branch,
            "--draft",
            "--title",
            "Restore the previous behavior after a regression",
            "--body-file",
            body,
          ],
          { cwd: worktree, timeout: 30000 },
        )
      ).stdout.trim();
    } finally {
      const { unlink } = await import("node:fs/promises");
      await unlink(body);
    }
    console.log(
      JSON.stringify(
        { ...plan, state: "opened", branch, worktree, pullRequest },
        null,
        2,
      ),
    );
  } catch (error) {
    console.error(
      `Rollback preparation stopped. Preserve and inspect ${worktree}; no production change was made.`,
    );
    throw error;
  }
}
