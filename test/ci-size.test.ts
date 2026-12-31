// Failures: a pull request fails because of its size; a large one gets no
// warning; tests, pictures, lock files or generated files count; a moved file
// counts as two, or with all its lines; or a broken check passes.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { sizeWarning } from "../scripts/ci-size.mjs";

test("only a large change gets a warning", () => {
  assert.equal(sizeWarning({ files: 40, lines: 1000 }), undefined);
  for (const size of [
    { files: 41, lines: 1 },
    { files: 1, lines: 1001 },
  ])
    assert.match(sizeWarning(size) || "", /^This is a large change to review/);
});

test("the size of a real change leaves out moves, tests, pictures and generated files", () => {
  const root = mkdtempSync(join(tmpdir(), "lux-size-"));
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=CI",
        "-c",
        "user.email=ci@example.test",
        "-c",
        "core.hooksPath=/dev/null",
        ...args,
      ],
      { cwd: root, encoding: "utf8" },
    ).trim();
  const lines = (count: number, text = "line") =>
    Array.from({ length: count }, (_, i) => `${text} ${i}\n`).join("");
  const commit = () => {
    git("add", "--all");
    git("commit", "--quiet", "--message", "Change");
    return git("rev-parse", "HEAD");
  };
  const size = (base: string) =>
    spawnSync(
      process.execPath,
      [resolve("scripts/ci-size.mjs"), "--base", base],
      {
        cwd: root,
        encoding: "utf8",
        env: { ...process.env, GITHUB_ACTIONS: "true" },
      },
    );
  try {
    git("init", "--quiet");
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src/moved.ts"), lines(3000));
    writeFileSync(join(root, "src/edited.ts"), "before\n");
    writeFileSync(join(root, "src/deleted.ts"), lines(2));
    const base = commit();
    git("mv", "src/moved.ts", "src/new name.ts");
    git("rm", "--quiet", "src/deleted.ts");
    writeFileSync(join(root, "src/edited.ts"), "after\n");
    writeFileSync(join(root, "bun.lock"), lines(5000, "lock"));
    mkdirSync(join(root, "test"));
    writeFileSync(join(root, "test/new-browser.ts"), lines(5000, "check"));
    writeFileSync(join(root, "src/new.test.ts"), lines(5000, "check"));
    writeFileSync(join(root, "logo.svg"), lines(5000, "path"));
    writeFileSync(join(root, "data.bin"), Buffer.from([0, 1, 2, 0]));
    commit();
    const small = size(base);
    assert.equal(small.status, 0, small.stderr);
    // The move, the edit, the deletion and the binary file.
    assert.equal(small.stdout, "4 lines in 4 files outside tests.\n");
    writeFileSync(join(root, "src/large.ts"), lines(1200, "new"));
    commit();
    const large = size(base);
    assert.equal(large.status, 0, large.stderr);
    assert.equal(
      large.stdout,
      "::warning::This is a large change to review: 1,204 lines in 5 files outside tests.\n",
    );
    assert.notEqual(size("f".repeat(40)).status, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
