import { build } from "esbuild";
import { chromium } from "playwright";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import {
  readFile,
  writeFile,
  mkdir,
  mkdtemp,
  rm,
  rename,
  stat,
  readdir,
} from "node:fs/promises";
import { watch } from "node:fs";
import { availableParallelism } from "node:os";
import { resolve, join, extname, relative } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  screens,
  devices,
  previewUrl,
  type Device,
} from "../app/design/screens.ts";
import { themeScript } from "../web/theme-script.ts";

// CI cases run from directories that link to this source. Hash the same names
// there, so they reuse the checked collection.
const root = fileURLToPath(new URL("..", import.meta.url));
const output = resolve("public/design-thumbnails");
async function assetFiles(folder: string): Promise<string[]> {
  const files = await readdir(folder, { withFileTypes: true });
  const nested = await Promise.all(
    files.map(async (file) =>
      file.isDirectory()
        ? assetFiles(join(folder, file.name))
        : [join(folder, file.name)],
    ),
  );
  return nested.flat().sort();
}
// A changed source invalidates the whole collection; unchanged builds reuse it.
// Collections publish atomically: readers keep the last complete set until
// the new manifest is published. Isolated captures share the available cores, up
// to eight; watch mode still coalesces edits into one collection at a time.
export async function generateThumbnails() {
  await mkdir(".cache", { recursive: true });
  const temporary = await mkdtemp(resolve(".cache/design-capture-"));
  const server = createServer((request, response) => {
    void (async () => {
      const path = new URL(request.url || "/", "http://localhost").pathname;
      if (path === "/design/preview") {
        response.setHeader("Content-Type", "text/html");
        response.end(
          `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width, initial-scale=1"><script>${themeScript}</script><link rel="stylesheet" href="/entry.css"></head><body><div id="root"></div><script type="module" src="/entry.js"></script></body></html>`,
        );
        return;
      }
      for (const folder of [temporary, resolve("public")]) {
        const file = resolve(folder, `.${decodeURIComponent(path)}`);
        if (relative(folder, file).startsWith("..")) continue;
        try {
          const body = await readFile(file);
          const type =
            {
              ".css": "text/css",
              ".js": "text/javascript",
              ".png": "image/png",
              ".svg": "image/svg+xml",
              ".woff2": "font/woff2",
            }[extname(file)] || "application/octet-stream";
          response.setHeader("Content-Type", type);
          response.end(body);
          return;
        } catch {
          /* Try the public assets after the capture bundle. */
        }
      }
      response.writeHead(404).end();
    })().catch(() => response.writeHead(500).end());
  });
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    const bundle = await build({
      absWorkingDir: root,
      entryPoints: ["app/design/capture-entry.tsx"],
      entryNames: "entry",
      outdir: temporary,
      bundle: true,
      splitting: true,
      format: "esm",
      platform: "browser",
      target: "es2023",
      minify: true,
      metafile: true,
      define: {
        "process.env.NODE_ENV": '"production"',
        "process.env.LUX_BUILD_SOURCE_SHA": '"design-preview"',
      },
      loader: { ".woff2": "file", ".woff": "file" },
      logLevel: "warning",
    });
    const hash = createHash("sha256").update(
      await readFile(new URL(import.meta.url)),
    );
    for (const file of Object.keys(bundle.metafile.inputs).sort())
      hash.update(file).update(await readFile(resolve(root, file)));
    // Public logos appear in the actual screens too.
    for (const folder of ["public/model-providers", "public/integrations"])
      for (const file of await assetFiles(folder))
        hash.update(file).update(await readFile(file));
    hash.update(await readFile("public/logo.png"));
    const revision = hash.digest("hex").slice(0, 16);
    const entries = screens.flatMap((screen) =>
      (Object.keys(devices) as Device[]).flatMap((device) =>
        (["light", "dark"] as const).map((mode) => ({
          screen: screen.id,
          device,
          mode,
          file: `${screen.id}-${device}-${mode}.png`,
        })),
      ),
    );
    try {
      const previous = JSON.parse(
        await readFile(join(output, "manifest.json"), "utf8"),
      ) as { revision: string };
      if (
        previous.revision === revision &&
        (
          await Promise.all(
            entries.map((entry) =>
              stat(join(output, revision, entry.file)).then(
                () => true,
                () => false,
              ),
            ),
          )
        ).every(Boolean)
      ) {
        console.log(`Design thumbnails are current (${entries.length}).`);
        return;
      }
    } catch {
      /* A first or interrupted build needs a fresh collection. */
    }
    await new Promise<void>((done, fail) => {
      server.once("error", fail);
      server.listen(0, "127.0.0.1", done);
    });
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("No capture port available.");
    const origin = `http://127.0.0.1:${address.port}`;
    const launch = () =>
      chromium.launch({
        executablePath: process.env.LUX_DESIGN_CHROMIUM,
        timeout: 30_000,
      });
    try {
      browser = await launch();
    } catch (error) {
      if (
        !(error instanceof Error) ||
        !/Executable doesn't exist|Host system is missing dependencies|error while loading shared libraries|Missing libraries:/.test(
          error.message,
        )
      )
        throw error;
      // Install only missing browser prerequisites, with one bounded attempt.
      // Linux build containers also need Chromium's system libraries.
      const install = spawnSync(
        process.execPath,
        [
          "node_modules/playwright/cli.js",
          "install",
          "chromium",
          "--only-shell",
          ...(process.platform === "linux" ? ["--with-deps"] : []),
        ],
        { stdio: "inherit", timeout: 180_000 },
      );
      if (install.status !== 0)
        throw new Error("Could not install the thumbnail browser.");
      browser = await launch();
    }
    const generated = join(temporary, "images");
    await mkdir(generated);
    const captureBrowser = browser;
    const capture = async (entry: (typeof entries)[number]) => {
      const context = await captureBrowser.newContext({
        viewport: devices[entry.device],
        colorScheme: entry.mode,
        reducedMotion: "reduce",
        timezoneId: "UTC",
        deviceScaleFactor: entry.device === "desktop" ? 0.5 : 1,
      });
      try {
        // A missed demo interception must fail instead of contacting a service.
        await context.route("**/*", async (route) => {
          const url = new URL(route.request().url());
          if (url.origin !== origin || url.pathname.startsWith("/api/")) {
            await route.abort();
            return;
          }
          await route.continue();
        });
        const page = await context.newPage();
        const errors: string[] = [];
        page.on("pageerror", (error) => errors.push(error.message));
        page.on("console", (message) => {
          if (message.text().startsWith("Demo has no answer for"))
            errors.push(message.text());
        });
        await page.clock.setFixedTime(new Date("2026-12-01T12:00:00Z"));
        await page.goto(origin + previewUrl(entry.screen, entry.mode));
        await page.waitForFunction(
          () =>
            document.documentElement.dataset.designReady === "true" ||
            !!document.querySelector("[data-design-failed]"),
          undefined,
          { timeout: 20_000 },
        );
        const failure = (await page.locator("[data-design-failed]").count())
          ? await page.locator("[data-design-failed]").textContent()
          : null;
        if (failure) throw new Error(`${entry.screen}: ${failure}`);
        if (errors.length)
          throw new Error(`${entry.screen}: ${errors.join("; ")}`);
        await page.screenshot({
          path: join(generated, entry.file),
          animations: "disabled",
        });
      } finally {
        await context.close();
      }
      console.log(`Captured ${entry.screen} (${entry.device}, ${entry.mode}).`);
    };
    // A failed capture stops new work. Its sibling finishes and closes before
    // cleanup, and no incomplete collection can replace the current manifest.
    let next = 0;
    let failed = false;
    const worker = async () => {
      while (!failed && next < entries.length) {
        const entry = entries[next++]!;
        try {
          await capture(entry);
        } catch (error) {
          failed = true;
          throw error;
        }
      }
    };
    const results = await Promise.allSettled(
      Array.from({ length: Math.min(8, availableParallelism()) }, worker),
    );
    const failure = results.find((result) => result.status === "rejected");
    if (failure?.status === "rejected") throw failure.reason;
    await mkdir(output, { recursive: true });
    const generation = join(output, revision);
    await rm(generation, { recursive: true, force: true });
    await rename(generated, generation);
    const manifest = {
      revision,
      generatedAt: new Date().toISOString(),
      entries,
    };
    await writeFile(
      join(output, "manifest.next.json"),
      `${JSON.stringify(manifest, null, 2)}\n`,
    );
    await rename(
      join(output, "manifest.next.json"),
      join(output, "manifest.json"),
    );
    // Keep the last two complete generations for readers finishing a refresh.
    const generations = (await readdir(output)).filter((name) =>
      /^[a-f0-9]{16}$/.test(name),
    );
    const recent = await Promise.all(
      generations.map(async (name) => ({
        name,
        time: (await stat(join(output, name))).mtimeMs,
      })),
    );
    for (const old of recent.sort((a, b) => b.time - a.time).slice(2))
      await rm(join(output, old.name), { recursive: true, force: true });
    console.log(`Updated ${entries.length} design thumbnails.`);
  } finally {
    await browser?.close();
    await new Promise<void>((done) => server.close(() => done()));
    await rm(temporary, { recursive: true, force: true });
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  if (process.argv.includes("--watch")) {
    let pending = false;
    let running = false;
    let debounce: ReturnType<typeof setTimeout> | undefined;
    const refresh = async () => {
      if (running) {
        pending = true;
        return;
      }
      running = true;
      do {
        pending = false;
        // Reload the inventory too when screens are added during development.
        await new Promise<void>((done) => {
          const child = spawn(process.execPath, [process.argv[1]!], {
            stdio: "inherit",
          });
          const stop = () => {
            child.kill("SIGTERM");
            process.exit(0);
          };
          process.once("SIGTERM", stop);
          process.once("SIGINT", stop);
          child.once("error", (error) => console.error(error));
          child.once("close", () => {
            process.removeListener("SIGTERM", stop);
            process.removeListener("SIGINT", stop);
            done();
          });
        });
      } while (pending);
      running = false;
    };
    const changed = () => {
      clearTimeout(debounce);
      debounce = setTimeout(() => {
        void refresh();
      }, 500);
    };
    for (const folder of [
      "web",
      "src",
      "app/demo",
      "app/design",
      "public/model-providers",
      "public/integrations",
      "public/logo.png",
      "scripts/design-thumbnails.ts",
    ])
      watch(folder, { recursive: true }, changed);
    void refresh();
  } else await generateThumbnails();
}
