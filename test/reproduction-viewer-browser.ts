// Real browser -> hosted handlers -> isolated PostgreSQL. Failures: the dialog
// is not named for the finding, a thumbnail does not change the large
// screenshot, Expected is missing, Copy steps copies the wrong text, or the
// layout overflows at phone width, a URL in the steps is not an underlined
// link, or a path in What happened is not shown as code. Saves screenshots for review.
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Pool } from "pg";
import { chromium } from "playwright";
import { createLux } from "./local-server.ts";
import { seedRunState } from "./run-fixture.ts";
import { projectSchema, agentSchema } from "../src/domain.ts";
import { migrate } from "../scripts/migrate.ts";
import { PostgresStore } from "../src/postgres.ts";
import { hostedAPI, csrf, failure } from "../src/hosted-api.ts";

const url = process.env.LUX_TEST_DATABASE_URL;
assert(url && new URL(url).pathname.startsWith("/lux_test_"));
const admin = new Pool({ connectionString: url });
const schema = `repro_${randomUUID().replaceAll("-", "")}`;
await admin.query(`CREATE SCHEMA ${schema}`);
const scoped = new URL(url);
scoped.searchParams.set("options", `-c search_path=${schema}`);
const pool = new Pool({ connectionString: scoped.href });
await migrate(pool);
const owner = `clerk:user_${randomUUID()}`;
const store = new PostgresStore(owner, pool);
const directory = await mkdtemp(join(tmpdir(), "lux-repro-"));
process.env.OPENAI_API_KEY = "offline-synthetic";
process.env.LUX_CSRF_SECRET = randomBytes(32).toString("hex");
const app = await createLux({ directory, worker: false, port: 0 });
process.env.APP_ORIGIN = app.origin;
const browser = await chromium.launch();
const output = "test-results/reproduction-viewer";
await mkdir(output, { recursive: true });

// Small JPEG captures of a target page, drawn in the browser.
async function capture(heading: string, body: string) {
  const page = await browser.newPage({ viewport: { width: 960, height: 600 } });
  await page.setContent(
    `<body style="margin:0;font:15px -apple-system,sans-serif;color:#1a1f36;background:#fff">
      <div style="padding:16px 24px;border-bottom:1px solid #eef0f4;font-weight:700">Fieldwork</div>
      <main style="padding:80px 120px"><h1 style="font-size:30px">${heading}</h1><p>${body}</p></main>
    </body>`,
  );
  const data = (await page.screenshot({ type: "jpeg", quality: 60 })).toString(
    "base64",
  );
  await page.close();
  return { mediaType: "image/jpeg" as const, data };
}

try {
  const project = app.store.insert(
    "project",
    projectSchema.parse({
      name: "Fieldwork",
      origin: "https://fieldwork.example",
    }),
  );
  const agent = app.store.insert(
    "agent",
    agentSchema.parse({ projectId: project.id, name: "Checkout" }),
  );
  const run = await app.runner.startRun(agent.id);
  await seedRunState(app.store, run.id, "completed");
  const frames = [
    [
      "navigate",
      "https://fieldwork.example/guides/prices",
      await capture("Migrate to Prices", "Plans, SKUs, and line items."),
    ],
    [
      "click",
      "https://fieldwork.example/guides/prices",
      await capture("Migrate to Prices", "The SKUs link is selected."),
    ],
    [
      "screenshot",
      "https://fieldwork.example/api/skus",
      await capture("Page not found", "We couldn't find that page."),
    ],
  ] as const;
  // Frames are captured moments apart; the saved list is not in that order.
  const evidence = [];
  for (const [action, page, screenshot] of frames) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    evidence.push(
      app.store.insert("evidence", {
        runId: run.id,
        phase: "explore",
        kind: "browser",
        contextId: run.id,
        action: { action },
        observation: { url: page, screenshot },
      }),
    );
  }
  const steps =
    "1. Open https://fieldwork.example/guides/prices.\n2. Click “SKUs”.\n3. A page not found screen opens.";
  const finding = app.store.insert("finding", {
    projectId: project.id,
    runId: run.id,
    title: "The “SKUs” link in the prices guide goes to a missing page",
    surface: "https://fieldwork.example/guides/prices",
    impact: "Readers reach a dead end.",
    suggestedFix: "Point the link to the Prices section.",
    severity: "medium",
    expected: "The link opens the SKUs reference.",
    actual: "The link goes to /api/skus, which returns 404.",
    steps,
    basis: "The guide links to this page.",
    verification: "Reproduced in a fresh session.",
    status: "confirmed",
    evidenceIds: evidence.map((item) => item.id),
    fingerprint: "repro-viewer",
  });
  for (const kind of [
    "project",
    "agent",
    "run",
    "evidence",
    "finding",
  ] as const)
    for (const record of app.store.list(kind))
      await pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,$2,$3,$4)",
        [owner, kind, record.id, JSON.stringify(record)],
      );
  const original = app.server.listeners("request")[0]!;
  app.server.removeAllListeners("request");
  app.server.on("request", async (req, res) => {
    const path = new URL(req.url || "/", app.origin).pathname;
    if (!path.startsWith("/api/findings"))
      return (original as (r: typeof req, s: typeof res) => void)(req, res);
    const chunks = [];
    for await (const c of req) chunks.push(c);
    let response: Response;
    try {
      response = await hostedAPI(
        new Request(app.origin + req.url, {
          method: req.method,
          headers: {
            ...Object.fromEntries(
              Object.entries(req.headers).filter(
                ([, v]) => typeof v === "string",
              ) as [string, string][],
            ),
            origin: app.origin,
            "x-lux-csrf": csrf(owner),
          },
          body: ["GET", "HEAD"].includes(req.method || "GET")
            ? undefined
            : Buffer.concat(chunks),
        }),
        owner,
        undefined,
        store,
      );
    } catch (cause) {
      response = failure(cause);
    }
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  });

  for (const [label, width, height] of [
    ["desktop", 1440, 900],
    ["phone", 390, 844],
  ] as const)
    for (const colorScheme of ["dark", "light"] as const) {
      const context = await browser.newContext({
        viewport: { width, height },
        colorScheme,
        reducedMotion: "reduce",
        deviceScaleFactor: 2,
      });
      await context.grantPermissions(["clipboard-read", "clipboard-write"]);
      const page = await context.newPage();
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message));
      await page.goto(app.origin + "/#findings");
      await page
        .getByText(finding.title, { exact: true })
        .first()
        .waitFor({ timeout: 15000 })
        .catch(async (cause) => {
          await page.screenshot({ path: `${output}/failed-load.png` });
          throw cause;
        });
      const row = page.locator(`[data-finding-id="${finding.id}"]`);
      await row
        .getByRole("button", { name: "View reproduction", exact: true })
        .click();
      const dialog = page.getByRole("dialog", {
        name: finding.title,
        exact: true,
      });
      await dialog.waitFor();
      await dialog.getByText("Found", { exact: false }).first().waitFor();
      await dialog
        .getByRole("heading", { name: "Expected", exact: true })
        .waitFor();
      await dialog.getByText(finding.expected).waitFor();
      const link = dialog.getByRole("list").getByRole("link", {
        name: "fieldwork.example/guides/prices",
        exact: true,
      });
      assert.equal(
        await link.getAttribute("href"),
        "https://fieldwork.example/guides/prices",
      );
      assert.match(
        await link.evaluate((a) => getComputedStyle(a).textDecorationLine),
        /underline/,
      );
      const path = dialog
        .locator("section", {
          has: page.getByRole("heading", { name: "What happened" }),
        })
        .locator("code", { hasText: "/api/skus" });
      assert.equal(await path.count(), 1);
      assert.notEqual(
        await path.evaluate((c) => getComputedStyle(c).backgroundColor),
        "rgba(0, 0, 0, 0)",
      );
      const large = dialog.locator(".evidence-gallery > img");
      await large.waitFor();
      const thumbs = dialog.locator(".evidence-gallery-thumbs button");
      assert.equal(await thumbs.count(), 3);
      const thumbSrc = (i: number) =>
        thumbs.nth(i).locator("img").getAttribute("src");
      assert.equal(await large.getAttribute("src"), await thumbSrc(0));
      assert.equal(await thumbs.nth(0).getAttribute("aria-pressed"), "true");
      await thumbs.nth(2).click();
      assert.equal(await thumbs.nth(2).getAttribute("aria-pressed"), "true");
      assert.equal(await large.getAttribute("src"), await thumbSrc(2));
      assert.deepEqual(
        await Promise.all([0, 1, 2].map(thumbSrc)),
        evidence.map((item) => `/api/evidence/${item.id}/screenshot`),
      );
      await page.waitForFunction(() => {
        const img = document.querySelector<HTMLImageElement>(
          ".evidence-gallery > img",
        );
        return img?.complete && img.naturalWidth > 0;
      });
      const overflow = await page.evaluate(() => {
        const frame = document.getElementById("reproduction-viewer")!;
        return frame.scrollWidth - frame.clientWidth;
      });
      assert.ok(overflow <= 1, `Dialog overflows by ${overflow}px`);
      await page.screenshot({
        path: `${output}/${label}-${colorScheme}.png`,
      });
      if (label === "desktop" && colorScheme === "dark") {
        await dialog
          .getByRole("button", { name: "Copy steps", exact: true })
          .click();
        await dialog
          .getByRole("button", { name: "Copied", exact: true })
          .waitFor();
        assert.equal(
          await page.evaluate(() => navigator.clipboard.readText()),
          steps,
        );
      }
      assert.deepEqual(errors, []);
      await context.close();
    }
  console.log(`Saved screenshots to ${output}`);
} finally {
  await browser.close();
  await app.close();
  await pool.end();
  await admin.query(`DROP SCHEMA ${schema} CASCADE`);
  await admin.end();
  await rm(directory, { recursive: true, force: true });
}
