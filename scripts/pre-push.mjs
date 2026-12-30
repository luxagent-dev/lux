import { execFileSync } from "node:child_process";
import { readFileSync, mkdirSync, writeFileSync, existsSync } from "node:fs";

const started = performance.now();
const budgetMs = 9000;
const stages = [];
const git = (...args) =>
  execFileSync("git", args, { encoding: "utf8", timeout: 2000 }).trim();
const sourceSha = git("rev-parse", "HEAD");
let passed = false;
let paths = [];
try {
  const refs = readFileSync(0, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => line.split(" "));
  const pushes = refs.filter(([, sha]) => !/^0+$/.test(sha));
  if (pushes.some(([, sha]) => sha !== sourceSha))
    throw new Error("Check out the branch being pushed before pushing it.");
  if (
    pushes.length &&
    (git("diff", "--name-only") || git("diff", "--cached", "--name-only"))
  )
    throw new Error(
      "Commit or stash tracked changes before checking the pushed commit.",
    );
  const changed = new Set();
  for (const [, , , remote] of pushes) {
    let available = remote && !/^0+$/.test(remote);
    if (available) {
      try {
        git("cat-file", "-e", `${remote}^{commit}`);
      } catch {
        available = false;
      }
    }
    const result = available
      ? execFileSync(
          "git",
          [
            "diff",
            "--name-only",
            "--no-renames",
            "--diff-filter=ACMRD",
            "-z",
            remote,
            sourceSha,
          ],
          { encoding: "utf8" },
        )
      : execFileSync("git", ["ls-files", "-z"], { encoding: "utf8" });
    for (const file of result.split("\0").filter(Boolean)) changed.add(file);
  }
  paths = [...changed].sort();
  const present = paths.filter((path) => existsSync(path));
  const typed = paths.some((path) => /\.[cm]?[jt]sx?$/.test(path));
  const formatted = present.filter((path) =>
    /\.(?:[cm]?[jt]sx?|jsonc?|ya?ml|css|html|md)$/i.test(path),
  );
  const code = present.filter((path) => /\.[cm]?[jt]sx?$/.test(path));
  const docsCode = code.filter((path) => path.startsWith("docs/"));
  const deferDocsTypes =
    docsCode.length > 0 &&
    ["fumadocs-core", "fumadocs-mdx"].some(
      (name) => !existsSync(`docs/node_modules/${name}/package.json`),
    );
  const typedCode = deferDocsTypes
    ? code.filter((path) => !path.startsWith("docs/"))
    : code;
  if (deferDocsTypes)
    console.warn(
      "Deferring docs type-aware lint because Fumadocs dependencies are missing. Run `bun install --cwd docs --frozen-lockfile` to enable it locally.",
    );
  const checks = [
    ...(formatted.length
      ? [["bun", ["fmt", "--no-script", "--check", ...formatted]]]
      : []),
    ...(typedCode.length
      ? [
          [
            "bun",
            [
              "lint",
              "--no-script",
              "--type-aware",
              "--deny-warnings",
              ...typedCode,
            ],
          ],
        ]
      : []),
    ...(deferDocsTypes
      ? [["bun", ["lint", "--no-script", "--deny-warnings", ...docsCode]]]
      : []),
  ];
  if (typed) checks.push(["bun", ["check", "--no-script"]]);
  if (present.some((path) => /^(web|app)\/.*\.(?:tsx|css)$/.test(path)))
    checks.push([process.execPath, ["scripts/check-design.mjs"]]);
  for (const [command, args] of checks) {
    const start = performance.now();
    const remaining = Math.floor(budgetMs - (start - started));
    if (remaining <= 0) throw new Error("Pre-push checks exceeded 9 seconds.");
    try {
      execFileSync(command, args, { stdio: "inherit", timeout: remaining });
      stages.push({
        command,
        elapsedMs: performance.now() - start,
        passed: true,
      });
    } catch (error) {
      stages.push({
        command,
        elapsedMs: performance.now() - start,
        passed: false,
      });
      throw error;
    }
  }
  if (performance.now() - started > budgetMs)
    throw new Error("Pre-push checks exceeded 9 seconds.");
  passed = true;
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  mkdirSync("test-results", { recursive: true });
  const receipt = {
    sourceSha,
    paths,
    stages,
    budgetMs,
    elapsedMs: performance.now() - started,
    passed,
  };
  writeFileSync(
    "test-results/pre-push.json",
    JSON.stringify(receipt, null, 2) + "\n",
  );
}
