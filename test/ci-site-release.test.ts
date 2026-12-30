// Failures: a release that also changes the app, a shared style, a package, a
// setting or a script skips browser or hosted tests; a file moved out of the
// app, or a deleted or unknown file, counts as a public page; a file on the list
// is used by the dashboard or the server; a job of the release chooses other
// tests than the gate; or a selected test no longer exists.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  globSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { build } from "esbuild";
import { fullInventory, partitionPlan } from "../scripts/ci-partitions.mjs";
import { testInventory } from "../scripts/ci-plan.mjs";
import {
  isSiteFile,
  siteSelection,
  siteTests,
} from "../scripts/site-release.mjs";

const inventory = testInventory();

test("one file that is not a public page makes the release run everything", () => {
  const pages = [
    "app/homepage/hero.tsx",
    "app/homepage/landing.css",
    "app/(public)/blog/[post]/page.tsx",
    "content/guides/a-new-guide.md",
    "public/blog/picture.webp",
    "test/homepage-browser.ts",
  ];
  assert.deepEqual(siteSelection(pages, inventory), siteTests);
  // The releases of 28 December that changed only pages.
  assert(siteSelection(["app/information.ts"], inventory));
  for (const other of [
    "web/style.css",
    "web/workspace.css",
    "app/homepage/fonts/Inter.woff2",
    "app/layout.tsx",
    "app/auth-page.tsx",
    "app/sign-in/[[...sign-in]]/page.tsx",
    "app/content-pages.ts",
    "app/demo/demo-server.ts",
    "app/(public)/api/route.ts",
    "app/(public)/blog/helper.ts",
    "app/homepage-old/page.tsx",
    "package.json",
    "bun.lock",
    "docs/package.json",
    "next.config.ts",
    "vercel.json",
    "proxy.ts",
    ".github/workflows/check.yml",
    "scripts/site-release.mjs",
    "migrations/001.sql",
    "src/server.ts",
    "test/ui-audit.ts",
    "public/brand/lux-icon.png",
    "a-new-file",
  ]) {
    assert.equal(isSiteFile(other), false, other);
    assert.equal(siteSelection([...pages, other], inventory), undefined, other);
  }
  assert.equal(siteSelection([], inventory), undefined);
  assert.equal(siteSelection(undefined, inventory), undefined);
  assert.equal(
    siteSelection(pages, {
      ...inventory,
      browser: inventory.browser.filter(
        (file) => file !== "test/homepage-browser.ts",
      ),
    }),
    undefined,
  );
});

test("the whole release decides, also when files move or go", async () => {
  const root = mkdtempSync(join(tmpdir(), "lux-site-release-"));
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=CI",
        "-c",
        "user.email=ci@example.test",
        "-c",
        "core.hooksPath=/dev/null",
        ...args,
      ],
      { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    ).trim();
  const write = (path: string, text = "export {};\n") => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  const commit = () => {
    git("add", "--all");
    git("commit", "--quiet", "--message", "Change");
  };
  try {
    const lists = {
      unit: ["test/a.test.ts"],
      browser: ["test/app-browser.ts", ...siteTests.browser],
      hosted: ["test/app-http.ts", ...siteTests.hosted],
    };
    const command = (files: string[]) => `node --test ${files.join(" ")}`;
    write(
      "package.json",
      JSON.stringify({
        type: "module",
        scripts: {
          test: command(lists.unit),
          "test:browser": command(lists.browser),
          "test:hosted-browser": command(lists.hosted),
        },
      }),
    );
    for (const file of Object.values(lists).flat()) write(file);
    for (const file of [
      "app/homepage/hero.tsx",
      "app/homepage/old.tsx",
      "src/server.ts",
      "src/moving.ts",
    ])
      write(file, `export const name = ${JSON.stringify(file)};\n`);
    git("init", "--quiet", "--initial-branch=main");
    commit();
    const base = git("rev-parse", "HEAD");
    const release = async (...changes: (() => void)[]) => {
      git("checkout", "--quiet", "-B", "dev", base);
      // One commit for each merged pull request.
      for (const change of changes) {
        change();
        commit();
      }
      git("checkout", "--quiet", "-B", "candidate", base);
      git("merge", "--quiet", "--no-ff", "--message", "Release", "dev");
      const env = {
        CANDIDATE: git("rev-parse", "HEAD"),
        LUX_CI_UI_SCOPE: "candidate",
      };
      return Promise.all(
        [true, false].map((selectUi) => fullInventory({ root, env, selectUi })),
      );
    };
    const page = () => write("app/homepage/hero.tsx", "export const a = 1;\n");
    const site = [
      [page],
      [page, () => write("content/guides/new.md", "New\n")],
      [() => rmSync(join(root, "app/homepage/old.tsx"))],
      [
        () =>
          renameSync(
            join(root, "app/homepage/old.tsx"),
            join(root, "app/homepage/new.tsx"),
          ),
      ],
    ];
    for (const changes of site)
      // The gate and the jobs of the other tests make the same choice.
      for (const chosen of await release(...changes)) {
        assert.deepEqual(chosen, { unit: lists.unit, ...siteTests });
        const plan = partitionPlan(chosen, { unit: 1, browser: 3, hosted: 3 });
        assert.equal(plan.filter(({ suite }) => suite === "hosted").length, 3);
      }
    const full = [
      [page, () => write("src/server.ts", "export const b = 2;\n")],
      [page, () => write("notes.txt", "New\n")],
      [page, () => rmSync(join(root, "src/server.ts"))],
      [
        () =>
          renameSync(
            join(root, "src/moving.ts"),
            join(root, "app/homepage/moving.ts"),
          ),
      ],
    ];
    for (const changes of full)
      for (const chosen of await release(...changes)) {
        assert.deepEqual(chosen.hosted, [...lists.hosted].sort());
        assert.deepEqual(chosen.browser, [...lists.browser].sort());
      }

    // The hosted job names every test. A release runs those in its plan, and
    // stops without one. Other runs have no plan.
    const run = (scope: string) => {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        LUX_CI_UI_SCOPE: scope,
        LUX_TEST_DATABASE_URL: "",
      };
      for (const name of [
        "NODE_TEST_CONTEXT",
        "GITHUB_SHA",
        "LUX_TEST_PLAN",
        "LUX_TEST_SHARD",
      ])
        delete env[name];
      return spawnSync(
        process.execPath,
        [resolve("scripts/test-suite.mjs"), "hosted", "test/app-http.ts"],
        { cwd: root, env, encoding: "utf8" },
      ).stderr;
    };
    assert.match(run("candidate"), /ci-plan\.json/);
    assert.match(run(""), /require a disposable database/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("only public, sign-in and account pages use a file on the list", async () => {
  const pages = globSync("app/**/*.{ts,tsx}").filter((file) =>
    /\/(page|layout|route|error|not-found)\.tsx?$/.test(file),
  );
  const entryPoints = [
    ...pages,
    "app/robots.ts",
    "app/sitemap.ts",
    "proxy.ts",
    "web/main.tsx",
    "src/worker.ts",
    "scripts/serve.ts",
    ...globSync("test/*.ts"),
  ];
  const { metafile } = await build({
    // One bundle is much faster than one for each entry point.
    stdin: {
      contents: entryPoints
        .map((file) => `import ${JSON.stringify(`./${file}`)};`)
        .join("\n"),
      resolveDir: ".",
    },
    platform: "node",
    format: "esm",
    bundle: true,
    metafile: true,
    write: false,
    packages: "external",
    outdir: "dist",
    treeShaking: false,
    logLevel: "silent",
    loader: { ".woff2": "empty", ".png": "empty", ".svg": "empty" },
    plugins: [
      {
        name: "addresses",
        setup({ onResolve }) {
          onResolve({ filter: /^\// }, ({ path }) => ({
            path,
            external: true,
          }));
        },
      },
    ],
  });
  const importers = new Map<string, string[]>();
  for (const [file, { imports }] of Object.entries(metafile.inputs))
    for (const { path } of imports)
      importers.set(path, [...(importers.get(path) ?? []), file]);
  const selected = [...siteTests.browser, ...siteTests.hosted];
  const allowed = (file: string) =>
    /^app\/(\(public\)|sign-in|sign-up|reset-password|account\/password|alert-emails|approve|llms\.txt|markdown)\//.test(
      file,
    ) ||
    ["app/demo/page.tsx", "app/robots.ts", "app/sitemap.ts"].includes(file) ||
    // Unit tests always run. Other tests that no release runs don't matter.
    file.endsWith(".test.ts") ||
    selected.includes(file) ||
    (file.startsWith("test/") &&
      ![inventory.browser, inventory.ui, inventory.hosted]
        .flat()
        .includes(file));
  const listed = Object.keys(metafile.inputs).filter(isSiteFile);
  assert(listed.length > 80, "The list no longer matches the files.");
  for (const file of listed) {
    const users = new Set([file]);
    for (const user of users)
      for (const next of importers.get(user) ?? []) users.add(next);
    assert.deepEqual(
      [...users].filter((user) => entryPoints.includes(user) && !allowed(user)),
      [],
      `Take ${file} off the list in scripts/site-release.mjs.`,
    );
  }
  // Pictures are used by address.
  for (const file of globSync("{web,src}/**/*.{ts,tsx,css}"))
    assert.doesNotMatch(
      readFileSync(file, "utf8"),
      /["'`(]\/(blog|bugs|landing|integrations\/homepage)\/[\w./-]+\.\w+/,
      file,
    );
  for (const file of selected) assert(existsSync(file), file);
});
