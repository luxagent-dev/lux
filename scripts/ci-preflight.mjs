import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export function preflight(files) {
  const shared = files.some((file) =>
    /^(package(-lock)?\.json|tsconfig.*\.json|scripts\/(ci-|local\.ts|migrate\.ts|build-web\.mjs|verify\.mjs)|\.github\/workflows\/check\.yml)/.test(
      file,
    ),
  );
  return {
    ui:
      shared ||
      files.some((file) =>
        /^(web\/|app\/|src\/(reviews|review-|customer-guide)|proxy\.ts|next\.config\.|test\/.*(browser|fixture|local-server))/.test(
          file,
        ),
      ),
    database:
      shared ||
      files.some((file) =>
        /^(src\/|migrations\/|test\/.*\.test\.ts$)/.test(file),
      ),
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const files = execFileSync("git", ["diff", "--name-only", "HEAD^1", "HEAD"], {
    encoding: "utf8",
  })
    .trim()
    .split("\n");
  const checks = process.argv.includes("--full")
    ? { ui: true, database: true }
    : preflight(files);
  console.log(JSON.stringify({ files, ...checks }));
  for (const [name, enabled] of Object.entries(checks))
    appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${enabled}\n`);
}
