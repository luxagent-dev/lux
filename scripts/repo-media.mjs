// PR screenshots and videos belong on the pull request, not in git history.
// Deleting a committed file later does not shrink the clone, so this rule stops
// them before they land: nothing under .github/pr-evidence, and no screenshot
// or video over the size limit anywhere in the tree.
import { execFileSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";

export const mediaLimitBytes = 256 * 1024;
const MEDIA = /\.(png|jpe?g|gif|webp|avif|mp4|m4v|mov|webm|mkv)$/i;
const ATTACH =
  "attach screenshots and videos to the pull request instead of committing them.";

export function repositoryFiles(root) {
  const listed = execFileSync(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
    { cwd: root, encoding: "utf8" },
  )
    .split("\0")
    .filter((file) => file && existsSync(join(root, file)));
  return new Set(listed);
}

export function repositoryMediaProblems(root, files = repositoryFiles(root)) {
  const problems = [];
  for (const file of files) {
    const path = join(root, file);
    if (file.startsWith(".github/pr-evidence/"))
      problems.push(`${file} is PR evidence; ${ATTACH}`);
    else if (MEDIA.test(file) && statSync(path).size > mediaLimitBytes)
      problems.push(
        `${file} is larger than ${mediaLimitBytes / 1024} KiB; ${ATTACH}`,
      );
  }
  return problems;
}
