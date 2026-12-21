// Failures: a new file under .github/pr-evidence is accepted; a large
// screenshot or video elsewhere is accepted; an untracked file that is not
// ignored is missed; an ignored file (test-results) or a file deleted from the
// working tree is reported; the size limit is off by one; the repository's own
// small assets (public/brand, test fixtures) are rejected.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  mediaLimitBytes,
  repositoryMediaProblems,
} from "../scripts/repo-media.mjs";

const root = new URL("..", import.meta.url).pathname;

function repository(files: Record<string, number>, ignore = "") {
  const directory = mkdtempSync(join(tmpdir(), "lux-repo-media-"));
  execFileSync("git", ["init", "-q"], { cwd: directory });
  writeFileSync(join(directory, ".gitignore"), ignore);
  for (const [file, size] of Object.entries(files)) {
    mkdirSync(dirname(join(directory, file)), { recursive: true });
    writeFileSync(join(directory, file), Buffer.alloc(size));
  }
  return directory;
}

test("the repository's current files pass", () => {
  assert.deepEqual(repositoryMediaProblems(root), []);
});

test("PR evidence and large media are rejected, tracked or not", () => {
  const directory = repository(
    {
      ".github/pr-evidence/fix/receipt.json": 10,
      ".github/pr-evidence/fix/phone.png": 10,
      "artifacts/fix/desktop.png": mediaLimitBytes + 1,
      "test/visual-evidence/fix/flow.MP4": mediaLimitBytes * 4,
      "public/brand/logo.png": mediaLimitBytes,
      "test/fixtures/page.jpg": 1000,
      "test-results/capture.webm": mediaLimitBytes * 4,
      "src/data.json": mediaLimitBytes * 4,
      "gone.png": mediaLimitBytes * 4,
    },
    "test-results/\n",
  );
  try {
    execFileSync("git", ["add", "artifacts", "gone.png"], { cwd: directory });
    rmSync(join(directory, "gone.png"));
    const problems = repositoryMediaProblems(directory);
    assert.deepEqual(
      problems.map((problem: string) => problem.split(" ")[0]).sort(),
      [
        ".github/pr-evidence/fix/phone.png",
        ".github/pr-evidence/fix/receipt.json",
        "artifacts/fix/desktop.png",
        "test/visual-evidence/fix/flow.MP4",
      ],
    );
    assert.match(
      problems.join("\n"),
      /attach screenshots and videos to the pull request/,
    );
    mkdirSync(join(root, "test-results"), { recursive: true });
    writeFileSync(
      join(root, "test-results/repo-media.json"),
      JSON.stringify({ limitBytes: mediaLimitBytes, problems }, null, 2),
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
