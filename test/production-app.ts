import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { nextReady } from "./next-ready.ts";
import { spawn } from "node:child_process";
import { testPort } from "./test-port.ts";

// Starts the app built in a checkout without a database. The homepage and demo
// need none.
export async function startProductionApp(
  directory = ".",
  settings: Record<string, string> = {},
) {
  const port = testPort();
  const origin = `http://localhost:${port}`;
  const child = spawn(
    process.execPath,
    [
      "node_modules/next/dist/bin/next",
      "start",
      "-p",
      String(port),
      "-H",
      "localhost",
    ],
    {
      cwd: directory,
      env: {
        ...process.env,
        NODE_ENV: "production",
        NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "pk_live_Y2xlcmsubHV4LnRlc3Qk",
        CLERK_SECRET_KEY: "sk_live_local_only",
        APP_ORIGIN: origin,
        DATABASE_URL: "postgres://unused@127.0.0.1:1/unused",
        LUX_CSRF_SECRET: "local-demo-csrf-secret",
        LUX_ENCRYPTION_KEY: Buffer.alloc(32, 8).toString("base64"),
        ...settings,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  await nextReady(child, origin, "/demo", 20000);
  const demo = process.argv[1]?.endsWith("demo-page-browser.ts");
  console.log("PORT READY", process.argv[1], origin);
  try {
    await writeFile("test-results/port-" + (demo ? "demo" : "search"), origin);
    const deadline = Date.now() + 5000;
    let other;
    while (!other) {
      try {
        other = await readFile(
          "test-results/port-" + (demo ? "search" : "demo"),
          "utf8",
        );
      } catch (error) {
        if (Date.now() > deadline) throw error;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
    assert.notEqual(origin, other);
  } catch (error) {
    child.kill();
    throw error;
  }
  return { origin, close: () => child.kill() };
}
