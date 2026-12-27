import { after } from "node:test";
import { execFileSync } from "node:child_process";
import {
  constants,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

// Hosted runs use Playwright as published, without the patch in patches/. This
// runs a test file on a copy of the source next to that Playwright.
export async function testWithPublishedPlaywright(file: string) {
  const root = resolve(import.meta.dirname, "..");
  // bun-test-preload.mjs knows this folder.
  const copies = join(root, ".cache/published-playwright");
  mkdirSync(copies, { recursive: true });
  const copy = mkdtempSync(join(copies, "run-"));
  after(() => rmSync(copy, { recursive: true, force: true }));
  const modules = join(copy, "node_modules");
  mkdirSync(modules);
  const packages = ["playwright", "playwright-core"];
  for (const name of readdirSync(join(root, "node_modules")))
    if (!packages.includes(name))
      symlinkSync(join(root, "node_modules", name), join(modules, name));
  for (const name of [
    "src",
    "test",
    ...packages.map((name) => `node_modules/${name}`),
  ])
    cpSync(join(root, name), join(copy, name), {
      recursive: true,
      dereference: true,
      mode: constants.COPYFILE_FICLONE,
    });
  for (const name of ["migrations", "package.json", "scripts"])
    symlinkSync(join(root, name), join(copy, name));
  const core = join(modules, "playwright-core");
  const { version } = JSON.parse(
    readFileSync(join(core, "package.json"), "utf8"),
  );
  execFileSync(
    "git",
    [
      "apply",
      "--reverse",
      join(root, `patches/playwright-core@${version}.patch`),
    ],
    // Without this, Git takes the paths from the top of the repository.
    { cwd: core, env: { ...process.env, GIT_CEILING_DIRECTORIES: modules } },
  );
  await import(pathToFileURL(join(copy, "test", file)).href);
}
