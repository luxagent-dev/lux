import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { NATIVE_PLAYWRIGHT_VERSION } from "../src/native-browser-runtime.ts";
import { build } from "esbuild";
import { mkdir } from "node:fs/promises";
assert.equal(
  createRequire(import.meta.url)("playwright/package.json").version,
  NATIVE_PLAYWRIGHT_VERSION,
  "Keep the hosted browser package aligned with the lock file.",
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
  entryPoints: ["src/cli-installer.ts"],
  outfile: "dist/cli-installer.cjs",
  bundle: true,
  platform: "node",
  target: "node22",
  format: "cjs",
  minify: true,
  logLevel: "warning",
});

await build({
  entryPoints: ["src/sandbox-browser-bridge.ts"],
  outfile: "dist/sandbox-browser-bridge.cjs",
  bundle: true,
  platform: "node",
  target: "node22",
  format: "cjs",
  minify: true,
  logLevel: "warning",
});
