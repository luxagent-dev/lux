// Failures: a large pull request passes without a reason; one at the limit
// fails; pictures, lock files or generated files count; a moved file counts as
// two, or with all its lines; or a new label does not start the check again.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parse } from "yaml";
import { sizeProblem } from "../scripts/ci-size.mjs";

test("only a reason lets a pull request pass the limits", () => {
  assert.equal(sizeProblem({ files: 40, lines: 1000 }, []), undefined);
  for (const size of [
    { files: 41, lines: 1 },
    { files: 1, lines: 1001 },
  ]) {
    for (const labels of [[], ["bug"], ["large:"], ["large: "], ["enlarge: x"]])
      assert.match(sizeProblem(size, labels) || "", /add a label/);
    assert.equal(sizeProblem(size, ["bug", "large: moved files"]), undefined);
  }
});

test("the size of a real change leaves out moves, pictures and generated files", () => {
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
  const size = (base: string, labels: string[] = []) =>
    spawnSync(
      process.execPath,
      [resolve("scripts/ci-size.mjs"), "--base", base],
      {
        cwd: root,
        encoding: "utf8",
        env: { ...process.env, LABELS: JSON.stringify(labels) },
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
    writeFileSync(join(root, "logo.svg"), lines(5000, "path"));
    writeFileSync(join(root, "data.bin"), Buffer.from([0, 1, 2, 0]));
    commit();
    const small = size(base);
    assert.equal(small.status, 0, small.stderr);
    // The move, the edit, the deletion and the binary file.
    assert.equal(small.stdout, "4 files and 4 lines.\n");
    writeFileSync(join(root, "src/large.ts"), lines(1200, "new"));
    commit();
    const large = size(base);
    assert.equal(large.status, 1);
    assert.match(large.stdout, /changes 5 files and 1,204 lines/);
    assert.equal(size(base, ["large: one new screen"]).status, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a label starts the check again", () => {
  const { on, jobs } = parse(
    readFileSync(".github/workflows/size.yml", "utf8"),
  );
  for (const type of ["opened", "synchronize", "labeled", "unlabeled"])
    assert(on.pull_request.types.includes(type));
  assert.match(
    jobs.size.steps.at(-1).env.LABELS,
    /pull_request\.labels\.\*\.name/,
  );
});
