import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Page } from "playwright";
import { createLux } from "./local-server.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";

// A browser pauses Clerk's token timer in a background tab, so the first
// request after the tab returns can carry an expired token while the sign-in
// is still valid. Failures this checks:
// - a renewable 401 still shows the sign-in notice instead of retrying;
// - the retry repeats more than once, or loops when the retry is also 401;
// - a signed-out, failing, or never-answering Clerk leaves requests stuck or
//   hides the sign-in notice;
// - the same 401 renews Clerk's token more than once;
// - 403 or 500 renews the token or expires a valid session.
// Clerk is an external service: the page receives a stand-in session with the
// same getToken({ skipCache: true }) contract as Clerk's browser client.
type Renewal = "token" | "signed-out" | "error" | "hang";
const directory = await mkdtemp(join(tmpdir(), "lux-session-renewal-"));
const app = await createLux({ directory, port: 0, worker: false });
const project = app.store.insert(
  "project",
  projectSchema.parse({ origin: "https://shop.example.test" }),
);
app.store.insert(
  "agent",
  agentSchema.parse({ projectId: project.id, name: "Checkout recovery" }),
);
const output =
  process.env.LUX_SESSION_RENEWAL_ARTIFACTS || "test-results/session-renewal";
await mkdir(output, { recursive: true });
const browser = await chromium.launch();
const results: unknown[] = [];

async function openWorkspace(renewal: Renewal) {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    colorScheme: "dark",
    deviceScaleFactor: 2,
    reducedMotion: "reduce",
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  await page.clock.install();
  await page.addInitScript((renewal: Renewal) => {
    const record = window as unknown as { renewals: number };
    record.renewals = 0;
    (window as unknown as { Clerk: unknown }).Clerk = {
      session: {
        getToken(options: { skipCache?: boolean }) {
          if (!options?.skipCache) throw new Error("Expected a fresh token.");
          record.renewals++;
          if (renewal === "token") return Promise.resolve("renewed-token");
          if (renewal === "signed-out") return Promise.resolve(null);
          if (renewal === "error")
            return Promise.reject(new Error("Clerk is unavailable."));
          return new Promise(() => {});
        },
      },
    };
  }, renewal);
  await page.goto(`${app.origin}/#agents`);
  await page
    .getByRole("link", { name: "Checkout recovery", exact: true })
    .waitFor();
  return { context, page };
}

// Answers the next workspace reads with `statuses` in order, then passes
// reads through to the server.
async function stateResponses(page: Page, statuses: number[]) {
  const seen: number[] = [];
  await page.route("**/api/state*", async (route) => {
    const status = statuses[seen.length];
    seen.push(status ?? 200);
    if (status === undefined) return route.continue();
    return route.fulfill({
      status,
      json: {
        error:
          status === 401
            ? "Sign in to continue."
            : status === 403
              ? "You do not have access."
              : "Service unavailable.",
      },
    });
  });
  return seen;
}

const returnToTab = (page: Page) =>
  page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
const renewals = (page: Page) =>
  page.evaluate(() => (window as unknown as { renewals: number }).renewals);
const notice = (page: Page) => page.locator("#notice.session-notice");

try {
  {
    // Renewed token: the same read is retried once and the page keeps working.
    const { context, page } = await openWorkspace("token");
    const seen = await stateResponses(page, [401]);
    await returnToTab(page);
    await page.waitForFunction(
      () => (window as unknown as { renewals: number }).renewals === 1,
    );
    await page.clock.runFor(2000);
    await page
      .getByRole("link", { name: "Checkout recovery", exact: true })
      .waitFor();
    assert.deepEqual(seen, [401, 200]);
    assert.equal(await notice(page).count(), 0);
    assert.equal(await renewals(page), 1);
    await page.screenshot({ path: `${output}/renewed.png` });
    results.push({ case: "renewed", reads: seen, renewals: 1 });
    await context.close();
  }

  {
    // Renewed token but the retry is still rejected: expire, never loop.
    const { context, page } = await openWorkspace("token");
    const seen = await stateResponses(page, [401, 401, 401]);
    await returnToTab(page);
    await notice(page).waitFor();
    await page.clock.runFor(2000);
    assert.deepEqual(seen, [401, 401]);
    assert.equal(await renewals(page), 1);
    await returnToTab(page);
    await page.clock.runFor(100);
    assert.deepEqual(seen, [401, 401]);
    results.push({ case: "retry-rejected", reads: seen, renewals: 1 });
    await context.close();
  }

  for (const renewal of ["signed-out", "error"] as const) {
    // Clerk has no sign-in or fails: show the sign-in notice without a retry.
    const { context, page } = await openWorkspace(renewal);
    const seen = await stateResponses(page, [401, 401]);
    await returnToTab(page);
    await notice(page).waitFor();
    assert.deepEqual(seen, [401]);
    assert.equal(await renewals(page), 1);
    results.push({ case: renewal, reads: seen, renewals: 1 });
    await context.close();
  }

  {
    // Clerk never answers: the request gives up after the renewal timeout.
    const { context, page } = await openWorkspace("hang");
    const seen = await stateResponses(page, [401, 401]);
    await returnToTab(page);
    await page.waitForFunction(
      () => (window as unknown as { renewals: number }).renewals === 1,
    );
    await page.clock.runFor(9000);
    assert.equal(await notice(page).count(), 0);
    await page.clock.runFor(1500);
    await notice(page).waitFor();
    assert.deepEqual(seen, [401]);
    results.push({ case: "hang", reads: seen, renewals: 1 });
    await context.close();
  }

  for (const status of [403, 500]) {
    // Permission and service errors are not session problems.
    const { context, page } = await openWorkspace("token");
    const seen = await stateResponses(page, [status]);
    await returnToTab(page);
    await page
      .getByText(
        status === 403 ? "You do not have access." : "Service unavailable.",
        { exact: true },
      )
      .waitFor();
    assert.equal(await notice(page).count(), 0);
    assert.equal(await renewals(page), 0);
    assert.deepEqual(seen, [status]);
    results.push({ case: `status-${status}`, reads: seen, renewals: 0 });
    await context.close();
  }

  await writeFile(
    join(output, "receipt.json"),
    JSON.stringify(
      {
        passed: true,
        scenario:
          "After a 401, the workspace asks Clerk for a fresh token once and retries the request once; otherwise it shows the existing sign-in notice.",
        fixtures:
          "Local Lux server, intercepted workspace reads, and a stand-in Clerk session with getToken({ skipCache: true }). Real Clerk renewal needs a live acceptance check.",
        command: "node test/session-renewal-browser.ts",
        results,
      },
      null,
      2,
    ) + "\n",
  );
} finally {
  await browser.close();
  await app.close();
  await rm(directory, { recursive: true, force: true });
}
