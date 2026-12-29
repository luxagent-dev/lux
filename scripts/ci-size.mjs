// Fails a pull request that is too large to review, unless a label says why.
//
//   LABELS='["large: moved files"]' node scripts/ci-size.mjs --base <commit>
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

export const limits = { files: 40, lines: 1000 };

// Written by a script, or by the package manager.
const generated = new Set([
  "bun.lock",
  "docs/bun.lock",
  "scripts/release-sandbox/package-lock.json",
  "docs/api.json",
  "scripts/ci-test-durations.json",
]);
const picture = /\.(?:avif|gif|ico|jpe?g|png|svg|webp)$/i;

/**
 * Counts the files and lines of `git diff --numstat -z`. A moved file has its
 * old and new path in two more fields.
 *
 * @param {string} numstat
 */
export function pullRequestSize(numstat) {
  const fields = numstat.split("\0");
  let files = 0;
  let lines = 0;
  for (let i = 0; i < fields.length - 1; i++) {
    const [added, removed, name] = fields[i].split("\t");
    const path = name || fields[(i += 2)];
    assert(path, "The list of changes is incomplete.");
    if (generated.has(path) || picture.test(path)) continue;
    files++;
    // Git counts no lines in a binary file.
    if (added !== "-") lines += Number(added) + Number(removed);
  }
  return { files, lines };
}

/** @param {{files: number, lines: number}} size @param {string[]} labels */
export function sizeProblem({ files, lines }, labels) {
  if (files <= limits.files && lines <= limits.lines) return;
  if (labels.some((label) => /^large: *\S/i.test(label))) return;
  const count = (value) => value.toLocaleString("en-US");
  return `This pull request changes ${count(files)} files and ${count(lines)} lines. The limit is ${count(limits.files)} files and ${count(limits.lines)} lines. Split it into smaller pull requests. If it must stay whole, add a label that says why, such as "large: moved files".`;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const [flag, base] = process.argv.slice(2);
  assert(
    flag === "--base" && /^[a-f0-9]{40}$/.test(base),
    "Missing pull request base.",
  );
  const size = pullRequestSize(
    execFileSync("git", ["diff", "--numstat", "-M", "-z", base, "HEAD"], {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    }),
  );
  const problem = sizeProblem(size, JSON.parse(process.env.LABELS || "[]"));
  if (problem) {
    console.log(
      `${process.env.GITHUB_ACTIONS === "true" ? "::error::" : ""}${problem}`,
    );
    process.exitCode = 1;
  } else console.log(`${size.files} files and ${size.lines} lines.`);
}
