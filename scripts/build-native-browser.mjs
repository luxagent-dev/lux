import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { NATIVE_PLAYWRIGHT_VERSION } from "../src/native-browser-runtime.ts";
import { browserRoutesRedirects } from "../src/browser-network.ts";
import { build } from "esbuild";
import { mkdir } from "node:fs/promises";
assert.equal(
  createRequire(import.meta.url)("playwright/package.json").version,
  NATIVE_PLAYWRIGHT_VERSION,
  "Keep the hosted browser package aligned with the lock file.",
);
// Bun only warns when a patch no longer fits the installed version.
assert(
  browserRoutesRedirects(),
  "Playwright is missing the patch in patches/. Run bun install first. If Bun warns that the patch no longer applies, refresh it for this version.",
);
await mkdir("dist", { recursive: true });
await build({
  entryPoints: ["src/native-browser-server.ts"],
  outfile: "dist/native-browser.cjs",
  bundle: true,
  platform: "node",
  target: "node22",
  format: "cjs",
  minify: true,
  external: ["playwright"],
  logLevel: "warning",
});

await build({
  entryPoints: ["src/repository-test-runner.ts"],
  outfile: "dist/repository-test-runner.cjs",
  bundle: true,
  platform: "node",
  target: "node22",
  format: "cjs",
  minify: true,
  logLevel: "warning",
});

await build({
  entryPoints: ["src/cli-installer.ts"],
  outfile: "dist/cli-installer.cjs",
  bundle: true,
  platform: "node",
  target: "node22",
  format: "cjs",
  minify: true,
  logLevel: "warning",
});

// The command and the server it talks to are separate files, so that a command
// does not read the server's libraries.
for (const name of ["sandbox-browser-bridge", "sandbox-browser-bridge-server"])
  await build({
    entryPoints: [`src/${name}.ts`],
    outfile: `dist/${name}.cjs`,
    bundle: true,
    platform: "node",
    target: "node22",
    format: "cjs",
    minify: true,
    logLevel: "warning",
    plugins: [
      {
        name: "bridge-server-file",
        setup: (bundle) =>
          bundle.onResolve(
            { filter: /sandbox-browser-bridge-server\.ts$/ },
            (args) =>
              args.kind === "dynamic-import"
                ? { path: "./bridge-server.cjs", external: true }
                : undefined,
          ),
      },
    ],
  });
