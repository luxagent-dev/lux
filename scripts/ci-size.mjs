// Warns about a pull request that takes long to review. Size never fails one.
//
//   node scripts/ci-size.mjs --base <commit>
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const large = { files: 40, lines: 1000 };

// Written by a script, or by the package manager.
const generated = new Set([
  "bun.lock",
  "docs/bun.lock",
  "scripts/release-sandbox/package-lock.json",
  "docs/api.json",
  "scripts/ci-test-durations.json",
]);
const testFile = /^test\/|\.test\.[cm]?[jt]sx?$/;
const picture = /\.(?:avif|gif|ico|jpe?g|png|svg|webp)$/i;

/**
 * Counts the files and lines of `git diff --numstat -z`, without tests. A moved
 * file has its old and new path in two more fields.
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
    if (generated.has(path) || picture.test(path) || testFile.test(path))
      continue;
    files++;
    // Git counts no lines in a binary file.
    if (added !== "-") lines += Number(added) + Number(removed);
  }
  return { files, lines };
}

/** @param {{files: number, lines: number}} size */
export function sizeWarning({ files, lines }) {
  if (files <= large.files && lines <= large.lines) return;
  const count = (value) => value.toLocaleString("en-US");
  return `This is a large change to review: ${count(lines)} lines in ${count(files)} files outside tests.`;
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
  const warning = sizeWarning(size);
  if (warning)
    console.log(
      `${process.env.GITHUB_ACTIONS === "true" ? "::warning::" : ""}${warning}`,
    );
  else
    console.log(`${size.lines} lines in ${size.files} files outside tests.`);
}
