import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

// Lines of code in this checkout, tests included, for the CI page: lines with
// text in tracked source files. Copied libraries, minified files and saved
// review artifacts are not Lux code.
export function countSourceLines() {
  const files = execFileSync("git", ["ls-files", "-s", "-z"], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  }).split("\0");
  let lines = 0;
  for (const entry of files) {
    const [details, path] = entry.split("\t");
    if (
      !path ||
      !details.startsWith("100") ||
      !/\.(ts|tsx|js|jsx|mjs|cjs|css|sql|py|sh)$/.test(path) ||
      /^artifacts\/|\/vendor\/|\.min\.js$/.test(path)
    )
      continue;
    lines += readFileSync(path, "utf8").match(/^.*\S.*$/gm)?.length || 0;
  }
  return lines;
}
