// Prepares each unit test file for `bun test`, which loads this file before
// every test file. test-suite.mjs starts it; see there for the Node equivalents.
import { afterAll } from "bun:test";
import { plugin } from "bun";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { Pool } from "pg";

const root = realpathSync(resolve(import.meta.dirname, ".."));

// Bun swaps undici for its own partial copy. Production runs the installed one,
// so load that, and keep each package on the version installed for it.
function installedUndici(importer) {
  for (
    let folder = dirname(realpathSync(importer));
    ;
    folder = dirname(folder)
  ) {
    const file = join(folder, "node_modules/undici/index.js");
    if (existsSync(file)) return file;
    if (folder === dirname(folder)) throw new Error("undici is not installed.");
  }
}
const backoff = "[20, 50, 100, 100, 500]";
plugin({
  name: "lux-tests",
  setup(build) {
    const own = root.replaceAll(/[.\\/]/g, String.raw`\$&`);
    for (const filter of [
      new RegExp(`^${own}\\/(src|test|scripts|app)\\/.*\\.[cm]?[jt]s$`),
      /node_modules\/(@vercel\/(drives|sandbox)\/dist|discord\.js\/src|@discordjs\/[^/]+\/dist)\/.*\.[cm]?js$/,
    ])
      build.onLoad({ filter }, ({ path }) => ({
        contents: readFileSync(path, "utf8").replace(
          /((?:from|import|require\()\s*)(["'])undici\2/g,
          (_, before) => before + JSON.stringify(installedUndici(path)),
        ),
        loader: path.endsWith("ts") ? "ts" : "js",
      }));
    // The same faster element polling as test-playwright-polling.mjs.
    build.onLoad(
      { filter: /\/playwright-core\/lib\/coreBundle\.js$/ },
      ({ path }) => {
        const source = readFileSync(path, "utf8");
        if (source.split(backoff).length !== 2)
          throw new Error(
            "Playwright changed its retry schedule. Update this preload.",
          );
        return { contents: source.replace(backoff, "[20, 50, 100]") };
      },
    );
  },
});

// Tests start the command line app, the worker and scripts as child processes.
// Those run on Node in production, so they run on Node here.
process.execPath = process.env.LUX_TEST_NODE;

// Node ends a test file only when its timers have run, so an error thrown there
// fails the file. Bun moves straight on to the next file. Wait here as well.
const timers = new Set();
for (const kind of ["Timeout", "Interval"]) {
  const start = globalThis[`set${kind}`];
  const clear = globalThis[`clear${kind}`];
  globalThis[`set${kind}`] = Object.defineProperties((callback, ...rest) => {
    const timer = start(
      (...values) => {
        if (kind === "Timeout") timers.delete(timer);
        return callback(...values);
      },
      ...rest,
    );
    timers.add(timer);
    return timer;
  }, Object.getOwnPropertyDescriptors(start));
  globalThis[`clear${kind}`] = (timer) => {
    timers.delete(timer);
    clear(timer);
  };
}

await import("../test/offline-openai.ts");
const shared = process.env.LUX_TEST_DATABASE_URL;
await import("./test-database.mjs");
const owned = process.env.LUX_TEST_DATABASE_URL;

afterAll(async () => {
  while ([...timers].some((timer) => timer.hasRef())) await Bun.sleep(5);
  await Bun.sleep(0);
  if (owned !== shared) {
    const cleanup = new Pool({ connectionString: shared, max: 1 });
    try {
      await cleanup.query(
        `DROP DATABASE IF EXISTS ${new URL(owned).pathname.slice(1)} WITH (FORCE)`,
      );
    } finally {
      await cleanup.end();
    }
  }
  if (process.exitCode)
    throw new Error(`The test file set exit code ${process.exitCode}.`);
}, 60_000);
