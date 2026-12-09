// Builds the publishable lux command into dist/cli: bundled JavaScript plus a
// package.json for npm. Playwright stays a dependency because it downloads
// browsers and ships native helpers that can't be bundled.
import { build } from "esbuild";
import { copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { NATIVE_PLAYWRIGHT_VERSION } from "../src/native-browser-runtime.ts";

const CLI_PACKAGE = "luxagent";
const out = "dist/cli";
const root = JSON.parse(await readFile("package.json", "utf8"));
const version = (process.env.LUX_CLI_VERSION || root.version).replace(/^v/, "");
if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version))
  throw Error(`LUX_CLI_VERSION must be a semantic version, not ${version}.`);

await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });
await build({
  entryPoints: {
    lux: "scripts/lux.ts",
    "native-browser-server": "src/native-browser-server.ts",
  },
  outdir: out,
  outExtension: { ".js": ".mjs" },
  bundle: true,
  // Account commands load without the standalone runner's dependencies.
  splitting: true,
  platform: "node",
  target: "node22",
  format: "esm",
  minify: true,
  external: ["playwright", "playwright-core"],
  // Bundled CommonJS packages call require.
  banner: {
    js: "import{createRequire as __luxRequire}from'node:module';const require=__luxRequire(import.meta.url);",
  },
  logLevel: "warning",
});
await writeFile(
  `${out}/package.json`,
  JSON.stringify(
    {
      name: CLI_PACKAGE,
      version,
      description: root.description,
      license: root.license,
      repository: root.repository,
      type: "module",
      bin: { lux: "lux.mjs" },
      engines: { node: ">=22.13" },
      dependencies: { playwright: NATIVE_PLAYWRIGHT_VERSION },
    },
    null,
    2,
  ) + "\n",
);
await copyFile("LICENSE", `${out}/LICENSE`);
// lux connector installs this bundled Chromium seccomp profile for workers.
await copyFile(
  "infra/chromium-seccomp.LICENSE",
  `${out}/chromium-seccomp.LICENSE`,
);
