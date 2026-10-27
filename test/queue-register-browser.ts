import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const directory = await mkdtemp(join(tmpdir(), "lux-queue-ui-")),
  hook = join(directory, "transport.mjs"),
  output = "test-results/queue/setup-ui";
await mkdir(output, { recursive: true });
await writeFile(
  hook,
  "globalThis.fetch=async()=>Response.json({id:1,slug:'lux-queue-fixture',pem:'fixture-private-key'});",
);
const child = spawn(
  process.execPath,
  [
    "--import",
    hook,
    fileURLToPath(new URL("../scripts/queue-register.mjs", import.meta.url)),
  ],
  {
    env: { ...process.env, QUEUE_SETUP_DIR: directory },
    stdio: ["ignore", "pipe", "pipe"],
  },
);
let start = "";
child.stdout.on("data", (data) => {
  start += data;
});
const { url } = await new Promise<{ url: string }>((resolve, reject) => {
  const timer = setTimeout(
    () => reject(Error("Setup server did not start")),
    10000,
  );
  child.stdout.on("data", () => {
    const line = start.split("\n").find((s) => s.startsWith('{"url":'));
    if (line) {
      clearTimeout(timer);
      resolve(JSON.parse(line));
    }
  });
  child.once("error", reject);
});
const bin = execFileSync(
  "npm",
  ["exec", "--yes", "--package=lintapple@0.1.17", "--", "which", "lintapple"],
  { encoding: "utf8" },
).trim();
const { checkPage } = await import(
  resolve(dirname(realpathSync(bin)), "../src/index.js")
);
const { expectUI } = await import(
  resolve(dirname(realpathSync(bin)), "../src/playwright.js")
);
const policy = JSON.parse(await readFile("ui-policy.json", "utf8")),
  reports = [];
const browser = await chromium.launch(
  process.platform === "darwin" ? { channel: "chrome" } : {},
);
try {
  const page = await browser.newPage();
  await page.goto(url);
  const action = await page.locator("form").getAttribute("action");
  assert(action);
  const state = new URL(action).searchParams.get("state");
  assert(state);
  await page.goto(`${url}/callback?code=fixture&state=${state}`);
  await page.getByRole("heading", { name: "Lux queue registered" }).waitFor();
  for (const width of [390, 1440])
    for (const theme of ["light", "dark"] as const) {
      await page.setViewportSize({ width, height: 1000 });
      await page.emulateMedia({ colorScheme: theme });
      for (const [name, path] of [
        ["registration", "/"],
        ["registered", "/registered"],
        ["error", "/callback?code=fixture&state=wrong"],
        ["installed", `/installed?installation_id=1&state=${state}`],
      ]) {
        const response = await page.goto(url + path);
        assert.equal(response?.status(), name === "error" ? 400 : 200);
        const report = await checkPage(page, policy);
        const id = `${width}-${theme}-${name}`;
        await expectUI(
          page,
          {
            attach: async (_name: string, data: { body: string }) =>
              writeFile(`${output}/${id}-attachment.json`, data.body),
          },
          policy,
        );
        await writeFile(
          `${output}/${id}.json`,
          JSON.stringify(report, null, 2),
        );
        await page.screenshot({ path: `${output}/${id}.png`, fullPage: true });
        reports.push({ name: id, findings: report.findings });
      }
    }
  await writeFile(
    `${output}/report.json`,
    JSON.stringify(
      {
        command: "node test/queue-register-browser.ts",
        transport:
          "Real setup server and browser; simulated GitHub registration",
        states: reports.length,
        reports,
      },
      null,
      2,
    ),
  );
  console.log(`Queue setup browser check passed: ${reports.length} UI states.`);
} finally {
  await browser.close();
  child.kill("SIGTERM");
  await new Promise((resolve) => child.once("exit", resolve));
  await rm(directory, { recursive: true, force: true });
}
