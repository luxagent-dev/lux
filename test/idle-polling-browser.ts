import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Request } from "playwright";
import { createLux } from "./local-server.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { seedRunState } from "./run-fixture.ts";

// An open dashboard nobody touches stops reading the workspace, so the
// database can sleep. Failure cases: reads continue while nobody uses the
// page; reads stop while someone is using it; returning does not refresh at
// once, so the page shows stale data; a running test stops updating while
// someone watches it; showing a hidden tab no longer refreshes; touch input
// does not count as use.
const directory = await mkdtemp(join(tmpdir(), "lux-idle-polling-"));
const output = "test-results/idle-polling";
await mkdir(output, { recursive: true });
process.env.OPENAI_API_KEY = "offline-test-not-real";
const app = await createLux({ directory, worker: false, port: 0 });
const browser = await chromium.launch(
  process.platform === "darwin" ? { channel: "chrome" } : {},
);
const receipts: Record<string, unknown>[] = [];
const minute = 60000;

try {
  const project = app.store.insert(
    "project",
    projectSchema.parse({ name: "Shop", origin: "https://example.test" }),
  );
  const agent = app.store.insert(
    "agent",
    agentSchema.parse({ projectId: project.id, name: "Checkout" }),
  );
  const finished = await app.runner.startRun(agent.id);
  await seedRunState(app.store, finished.id, "completed");

  async function open(touch = false) {
    const context = await browser.newContext({
      viewport: touch
        ? { width: 390, height: 844 }
        : { width: 1440, height: 960 },
      hasTouch: touch,
      reducedMotion: "reduce",
    });
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    await page.clock.install();
    const reads: number[] = [];
    const pending = new Set<Request>();
    page.on("request", (request) => {
      if (new URL(request.url()).pathname === "/api/state") {
        reads.push(Date.now());
        pending.add(request);
      }
    });
    page.on("requestfinished", (request) => pending.delete(request));
    const settled = async () => {
      if (pending.size)
        await page.waitForEvent("requestfinished", () => pending.size === 0);
    };
    // The dashboard skips a poll while the previous read is in flight.
    // An idle page starts no read, so there is nothing to wait for.
    const advance = async (ms: number) => {
      for (let left = ms; left > 0; left -= 30000) {
        await page.clock.runFor(Math.min(30000, left));
        await settled();
      }
    };
    await page.goto(`${app.origin}/#agents`);
    await page.getByRole("link", { name: "Checkout", exact: true }).waitFor();
    await settled();
    reads.length = 0;
    return { context, page, reads, advance };
  }

  {
    const { context, page, reads, advance } = await open();
    await page.route(
      "**/api/state*",
      async (route) => {
        console.log("ORDER workspace response held");
        await new Promise((resolve) => setTimeout(resolve, 800));
        await route.continue();
      },
      { times: 4 },
    );
    await advance(2 * minute);
    const attended = reads.length;
    assert.ok(attended >= 3, `An attended page read ${attended} times.`);

    await advance(9 * minute);
    reads.length = 0;
    await advance(20 * minute);
    const idle = reads.length;
    assert.equal(idle, 0, "An unattended page kept reading the workspace.");

    // Data that changed while nobody looked appears on the first input.
    app.store.insert(
      "project",
      projectSchema.parse({ name: "Billing", origin: "https://billing.test" }),
    );
    reads.length = 0;
    const fresh = page.waitForResponse(
      async (response) =>
        new URL(response.url()).pathname === "/api/state" &&
        (await response.text()).includes("https://billing.test"),
      { timeout: 2000 },
    );
    await page.mouse.move(400, 300);
    await page.mouse.move(420, 320);
    await fresh;
    const onReturn = reads.length;
    assert.ok(onReturn >= 1, "Returning to the page did not refresh it.");
    await page.screenshot({ path: join(output, "returned.png") });

    // Reading keeps it attended: scrolling every few minutes keeps reads going.
    reads.length = 0;
    for (let step = 0; step < 4; step++) {
      await advance(4 * minute);
      await page.mouse.wheel(0, 200);
    }
    const reading = reads.length;
    assert.ok(reading >= 20, `A page in use read only ${reading} times.`);

    // Showing a hidden tab still refreshes at once.
    await advance(15 * minute);
    reads.length = 0;
    await page.evaluate(() => {
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => "visible",
      });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await page.waitForTimeout(500);
    const shown = reads.length;
    assert.ok(shown >= 1, "Showing the tab did not refresh it.");
    receipts.push({
      case: "desktop",
      readsInTwoAttendedMinutes: attended,
      readsInTwentyIdleMinutes: idle,
      readsOnReturn: onReturn,
      readsWhileScrollingSixteenMinutes: reading,
      readsWhenShown: shown,
    });
    await context.close();
  }

  {
    const { context, page, reads, advance } = await open(true);
    await advance(11 * minute);
    reads.length = 0;
    await advance(5 * minute);
    const idle = reads.length;
    assert.equal(idle, 0, "An unattended phone page kept reading.");
    await page.touchscreen.tap(200, 400);
    await page.waitForTimeout(500);
    const onTap = reads.length;
    assert.ok(onTap >= 1, "A tap did not count as returning.");
    receipts.push({
      case: "phone",
      readsInFiveIdleMinutes: idle,
      readsOnTap: onTap,
    });
    await context.close();
  }

  {
    // A test still running keeps the page current for someone watching it.
    await app.runner.startRun(agent.id);
    const { context, reads, advance } = await open();
    await advance(11 * minute);
    reads.length = 0;
    await advance(5 * minute);
    const running = reads.length;
    assert.ok(
      running >= 8,
      `A page with a running test read ${running} times.`,
    );
    receipts.push({ case: "running test", readsInFiveIdleMinutes: running });
    await context.close();
  }

  await writeFile(
    join(output, "idle-polling.json"),
    `${JSON.stringify({ checkedAt: new Date().toISOString(), receipts }, null, 2)}\n`,
  );
  console.log("Idle polling checks passed.");
} finally {
  await browser.close();
  await app.close();
  await rm(directory, { recursive: true, force: true });
}
