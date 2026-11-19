import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

const bin = execFileSync(
  "npm",
  ["exec", "--yes", "--package=lintapple@0.1.17", "--", "which", "lintapple"],
  { encoding: "utf8" },
).trim();
const root = resolve(dirname(realpathSync(bin)), "../src");
export const { checkPage } = await import(join(root, "index.js"));
export const { expectUI } = await import(join(root, "playwright.js"));
export const uiPolicy = JSON.parse(await readFile("ui-policy.json", "utf8"));
