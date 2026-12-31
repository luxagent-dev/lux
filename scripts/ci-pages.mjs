import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

// These hosted cases share the repository check's disposable PostgreSQL.
export const automationTests = [
  "test/enterprise-directory.ts",
  "test/enterprise-service-accounts.ts",
  "test/enterprise-run-admission.ts",
  "test/repository-admission.test.ts",
  "test/regression-hosted.test.ts",
  "test/repair-hosted.test.ts",
];

async function inputs(entryPoints, platform) {
  const { metafile } = await build({
    entryPoints,
    platform,
    format: "esm",
    bundle: true,
    metafile: true,
    write: false,
    packages: "external",
    outdir: "dist",
  });
  return new Set(Object.keys(metafile.inputs));
}

export async function pageSelector() {
  const [web, review, traces, repository] = await Promise.all([
    inputs(["web/main.tsx"], "browser"),
    inputs(["test/review-browser.ts"], "node"),
    inputs(["test/traces-browser.ts", "test/trace-preview.tsx"], "node"),
    inputs(
      [
        "test/repository-finding-browser.ts",
        "test/docs-pictures.ts",
        "test/connect-repository-browser.ts",
        "test/credits-first-browser.ts",
        "test/repository-investigation.test.ts",
        ...automationTests,
      ],
      "node",
    ),
  ]);
  return (changed) => {
    const both = changed.some(
      (path) =>
        web.has(path) ||
        /^(web\/(style\.css|workspace\.css|finding-marks\.css|dialog\/dialog\.css|index\.html)$|app\/homepage\/fonts\/|public\/(brand\/|integrations\/linear\/|logo\.png$))/.test(
          path,
        ) ||
        /^(patches\/|package\.json$|bun\.lock$|bunfig\.toml$|tsconfig\.json$|scripts\/(ci-pages\.mjs|build-web\.mjs|ci-browser-tools\.sh)$|\.github\/(actions\/(dependencies|browser-tools)\/|workflows\/check\.yml$))/.test(
          path,
        ),
    );
    const checks = [];
    if (
      both ||
      changed.some(
        (path) =>
          review.has(path) ||
          /^(ui-policy\.json$|test\/(review-tooltip-interactions\.json$|fixtures\/ui-media\/))/.test(
            path,
          ),
      )
    )
      checks.push("ci:review");
    if (both || changed.some((path) => traces.has(path)))
      checks.push("ci:traces");
    if (
      both ||
      changed.some(
        (path) =>
          repository.has(path) ||
          /^(app\/demo|docs\/public\/pictures)\//.test(path) ||
          /^(test\/offline-openai\.ts|scripts\/(ci-repository|build-native-browser)\.mjs)$/.test(
            path,
          ),
      )
    )
      checks.push("ci:repository");
    return checks;
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const [, , flag, base, plan] = process.argv;
  assert(
    flag === "--base" && /^[a-f0-9]{40}$/.test(base),
    "Missing pull request base.",
  );
  execFileSync("git", ["merge-base", "--is-ancestor", base, "HEAD"]);
  const changed = execFileSync(
    "git",
    ["diff", "--name-only", "--no-renames", "-z", base, "HEAD"],
    { encoding: "utf8" },
  )
    .split("\0")
    .filter(Boolean);
  const select = await pageSelector();
  const checks = select(changed);
  if (plan === "--plan") {
    assert(process.env.GITHUB_OUTPUT);
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      "checks=" + checks.join(" ") + "\n",
    );
  } else {
    // The backup runner has no step of its own for the docs.
    const docs = spawnSync("node", ["scripts/ci-docs.mjs", "--base", base], {
      stdio: "inherit",
    });
    if (docs.status !== 0) process.exitCode = 1;
    if (checks.length) {
      // The backup runner prepares the browser locally.
      execFileSync("bash", ["scripts/ci-browser-tools.sh", "browser"], {
        stdio: "inherit",
      });
      execFileSync("bun", ["scripts/build-web.mjs"], { stdio: "inherit" });
      execFileSync(
        "bun",
        ["run", "--parallel", "--no-exit-on-error", ...checks],
        { stdio: "inherit" },
      );
    }
  }
}
