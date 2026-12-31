// The docs are their own app in docs/, so the checks of the main app don't cover
// them. A change to the docs builds and checks them. A change to what only their
// tests read, such as a button's name or the API's inputs, runs those tests.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const SITE =
  /^(docs\/|(package\.json|bun\.lock|bunfig\.toml|\.oxlintrc\.json)$|scripts\/ci-(docs|pages)\.mjs$|\.github\/(actions\/dependencies\/|workflows\/check\.yml$))/;
const READ =
  /^((src|web)\/.*\.tsx?$|web\/style\.css$|app\/homepage\/fonts\/|scripts\/docs-api\.ts$|test\/docs-site\.test\.ts$)/;

const TESTS = ["node", "--test", "test/docs-site.test.ts"];
// The build writes the types of the pages, which the type check and lint need.
const BUILD = [
  ["bun", "install", "--cwd", "docs", "--frozen-lockfile"],
  ["bun", "run", "--cwd", "docs", "build"],
  ["bun", "run", "--cwd", "docs", "check"],
  ["bun", "scripts/lint.mjs", "docs"],
];

export function docsCommands(changed) {
  if (changed.some((path) => SITE.test(path))) return [TESTS, ...BUILD];
  return changed.some((path) => READ.test(path)) ? [TESTS] : [];
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const [, , flag, base] = process.argv;
  assert(
    flag === "--base" && /^[a-f0-9]{40}$/.test(base),
    "Missing pull request base.",
  );
  const changed = execFileSync(
    "git",
    ["diff", "--name-only", "--no-renames", "-z", base, "HEAD"],
    { encoding: "utf8" },
  )
    .split("\0")
    .filter(Boolean);
  const commands = docsCommands(changed);
  if (!commands.length) console.log("Nothing the docs use changed.");
  for (const [command, ...args] of commands) {
    console.log(`\n$ ${[command, ...args].join(" ")}`);
    execFileSync(command, args, { stdio: "inherit" });
  }
}
