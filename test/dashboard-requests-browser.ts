import { releaseCases } from "../scripts/test-cases.mjs";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { createLux } from "./local-server.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { seedRunState } from "./run-fixture.ts";
import { checkPage } from "./ui-audit.ts";

// Failure cases: a read error restarts itself through a changed callback;
// visibility refresh or navigation bypasses revisions or misses changes; an
// unchanged workspace skips the agent page's own read; the agent page waits
// for the workspace before reading its agent and project; navigation during a
// state/agent read starts obsolete reads, shows the old agent or loses
// workspace data.
const directory = await mkdtemp(join(tmpdir(), "lux-dashboard-requests-"));
const output = "test-results/dashboard-requests";
await mkdir(output, { recursive: true });
process.env.OPENAI_API_KEY = "offline-test-not-real";
const app = await createLux({ directory, worker: false, port: 0 });
const browser = await chromium.launch(
  process.platform === "darwin" ? { channel: "chrome" } : {},
);
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
const receipts: Record<string, unknown>[] = [];
try {
  const project = app.store.insert(
    "project",
    projectSchema.parse({ name: "Shop", origin: "https://example.test" }),
  );
  const agent = app.store.insert(
    "agent",
    agentSchema.parse({ projectId: project.id, name: "Checkout" }),
  );
  const run = await app.runner.startRun(agent.id);
  await seedRunState(app.store, run.id, "completed");
  const finding = app.store.insert("finding", {
    projectId: project.id,
    runId: run.id,
    title: "Address is lost after saving",
    status: "suspected",
    severity: "medium",
    surface: "https://example.test/addresses",
    expected: "The address persists.",
    actual: "The address disappears.",
    steps: "Save an address and reload.",
    basis: "The form offers to save the address.",
    evidenceIds: [],
    fingerprint: "dashboard-requests",
  });
  for (const [width, colorScheme] of releaseCases([390, 1440], [
    "light",
    "dark",
  ] as const)) {
    const page = await browser.newPage({
      viewport: { width, height: 960 },
      colorScheme,
      reducedMotion: "reduce",
    });
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    let reads = 0;
    await page.route(`**/api/findings/${finding.id}/read`, (route) => {
      reads++;
      return route.fulfill({
        status: reads <= 20 ? 503 : 200,
        json:
          reads <= 20
            ? { error: "Read status interrupted." }
            : { readAt: new Date().toISOString() },
      });
    });
    await page.goto(`${app.origin}/#finding/${finding.id}`);
    await page
      .getByRole("heading", { name: finding.title, exact: true })
      .waitFor();
    await page.getByText("Read status interrupted.", { exact: true }).waitFor();
    await page.waitForTimeout(200);
    receipts.push({ case: "read failure", width, colorScheme, reads });

    const stateUrls: string[] = [];
    page.on("request", (request) => {
      if (new URL(request.url()).pathname === "/api/state")
        stateUrls.push(request.url());
    });
    // A hash change keeps the document, so networkidle can resolve before
    // the route's state read starts. Wait for that read itself.
    const routeState = page.waitForResponse(
      (response) => new URL(response.url()).pathname === "/api/state",
    );
    await page.goto(`${app.origin}/#agents`);
    await routeState;
    await page.getByText(agent.name, { exact: true }).first().waitFor();
    await page.waitForLoadState("networkidle");
    stateUrls.length = 0;
    const visible = () =>
      page.evaluate(() => {
        Object.defineProperty(document, "visibilityState", {
          configurable: true,
          get: () => "visible",
        });
        document.dispatchEvent(new Event("visibilitychange"));
      });
    const unchangedResponse = page.waitForResponse(
      (response) => new URL(response.url()).pathname === "/api/state",
    );
    await visible();
    const unchanged = await (await unchangedResponse).json();
    await page.waitForLoadState("networkidle");
    receipts.push({
      case: "unchanged visibility",
      width,
      colorScheme,
      conditional: new URL(stateUrls[0]!).searchParams.has("revision"),
      unchanged: unchanged.unchanged === true,
    });

    // Navigation reuses the workspace revision. The agent page still reads
    // its agent, and a change made before navigating still appears.
    stateUrls.length = 0;
    const navigationState = page.waitForResponse(
      (response) => new URL(response.url()).pathname === "/api/state",
    );
    const agentRead = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === `/api/agents/${agent.id}`,
    );
    await page.evaluate((id) => {
      location.hash = `agent/${id}`;
    }, agent.id);
    const navigation = await (await navigationState).json();
    await agentRead;
    await page.locator(".agent-detail-grid").waitFor();
    app.store.update("agent", agent.id, { name: "Renamed checkout" });
    const renamedState = page.waitForResponse(
      (response) => new URL(response.url()).pathname === "/api/state",
    );
    await page.evaluate(() => {
      location.hash = "agents";
    });
    await renamedState;
    await page.getByText("Renamed checkout", { exact: true }).first().waitFor();
    app.store.update("agent", agent.id, { name: agent.name });
    receipts.push({
      case: "unchanged navigation",
      width,
      colorScheme,
      conditional: stateUrls.every((url) =>
        new URL(url).searchParams.has("revision"),
      ),
      unchanged: navigation.unchanged === true,
    });
    app.store.update("agent", agent.id, { name: "Updated checkout" });
    const changedResponse = page.waitForResponse(
      (response) => new URL(response.url()).pathname === "/api/state",
    );
    await visible();
    await changedResponse;
    await page.getByText("Updated checkout", { exact: true }).first().waitFor();
    app.store.update("agent", agent.id, { name: agent.name });

    let releaseState!: () => void;
    let stateStarted!: () => void;
    const started = new Promise<void>((resolve) => (stateStarted = resolve));
    const held = new Promise<void>((resolve) => (releaseState = resolve));
    let hold = true;
    // The agent and its project are read alongside the workspace. Leaving
    // the page while the workspace read is held must start no further
    // reads for it and must not show the agent.
    let left = false;
    const early: string[] = [];
    const obsolete: string[] = [];
    page.on("request", (request) => {
      const path = new URL(request.url()).pathname;
      if (
        path === `/api/agents/${agent.id}` ||
        path === `/api/projects/${project.id}`
      )
        (left ? obsolete : early).push(path);
    });
    await page.route("**/api/state*", async (route) => {
      if (hold) {
        hold = false;
        stateStarted();
        await held;
      }
      await route.continue();
    });
    await page.evaluate((id) => {
      location.hash = `agent/${id}`;
    }, agent.id);
    await started;
    await page.waitForTimeout(200);
    left = true;
    await page.evaluate(() => {
      location.hash = "agents";
    });
    await page.waitForFunction(
      () =>
        location.hash === "#agents" &&
        !document.querySelector(".agent-detail-grid"),
    );
    releaseState();
    await page.waitForResponse(
      (response) => new URL(response.url()).pathname === "/api/state",
    );
    await page.getByText(agent.name, { exact: true }).first().waitFor();
    await page.waitForTimeout(100);
    receipts.push({
      case: "abandoned agent",
      width,
      colorScheme,
      early: [...early].sort(),
      obsolete,
      shown: await page.locator(".agent-detail-grid").count(),
    });
    const report = await checkPage(page, policy);
    await writeFile(
      `${output}/${width}-${colorScheme}.json`,
      JSON.stringify(report, null, 2),
    );
    assert.deepEqual(report.findings, []);
    assert.deepEqual(errors, []);
    await page.close();
  }
  await writeFile(`${output}/receipt.json`, JSON.stringify(receipts, null, 2));
  for (const receipt of receipts) {
    if (receipt.case === "read failure") assert.equal(receipt.reads, 1);
    if (
      receipt.case === "unchanged visibility" ||
      receipt.case === "unchanged navigation"
    ) {
      assert.equal(receipt.conditional, true);
      assert.equal(receipt.unchanged, true);
    }
    if (receipt.case === "abandoned agent") {
      assert.deepEqual(receipt.early, [
        `/api/agents/${agent.id}`,
        `/api/projects/${project.id}`,
      ]);
      assert.deepEqual(receipt.obsolete, []);
      assert.equal(receipt.shown, 0);
    }
  }
  // Opening a page from its address starts its code without waiting for the
  // workspace read.
  for (const [hash, chunk] of [
    ["reviews", "reviews"],
    ["usage", "usage"],
    [`agent/${agent.id}`, "detail-parts"],
  ]) {
    const page = await browser.newPage();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route("**/api/state*", async (route) => {
      await held;
      await route.continue();
    });
    const code = page.waitForRequest(`**/chunks/${chunk}-*.js`);
    await page.goto(`${app.origin}/#${hash}`);
    await code;
    release();
    await page.locator("main h1").first().waitFor();
    await page.close();
  }
  // Opening a run or a finding starts its read without waiting for the
  // workspace read, and still shows the page once both reads finish.
  for (const overlap of [
    {
      case: "run overlap",
      hash: `run/${run.id}`,
      path: `/api/runs/${run.id}`,
      ready: ".run-layout",
    },
    {
      case: "finding overlap",
      hash: `finding/${finding.id}`,
      path: `/api/findings/${finding.id}/queue`,
      ready: `h1:has-text("${finding.title}"), h2:has-text("${finding.title}")`,
    },
  ]) {
    const overlapPage = await browser.newPage({
      viewport: { width: 1440, height: 960 },
      reducedMotion: "reduce",
    });
    try {
      await overlapPage.goto(`${app.origin}/#agents`);
      await overlapPage
        .getByText(agent.name, { exact: true })
        .first()
        .waitFor();
      await overlapPage.waitForLoadState("networkidle");
      let releaseState!: () => void;
      let stateHeld!: () => void;
      const held = new Promise<void>((resolve) => (stateHeld = resolve));
      const release = new Promise<void>((resolve) => (releaseState = resolve));
      await overlapPage.route("**/api/state*", async (route) => {
        stateHeld();
        await release;
        await route.continue();
      });
      const routeRead = overlapPage.waitForRequest(
        (request) => new URL(request.url()).pathname === overlap.path,
        { timeout: 5000 },
      );
      await overlapPage.evaluate((hash) => {
        location.hash = hash;
      }, overlap.hash);
      await held;
      const startedBeforeState = await routeRead.then(
        () => true,
        () => false,
      );
      releaseState();
      await overlapPage.locator(overlap.ready).first().waitFor();
      receipts.push({ case: overlap.case, startedBeforeState });
      await writeFile(
        `${output}/receipt.json`,
        JSON.stringify(receipts, null, 2),
      );
      assert.equal(startedBeforeState, true, overlap.case);
    } finally {
      await overlapPage.close();
    }
  }
  // A finding opened from its list reads its evidence with the finding, not
  // after it, and each address is read once.
  const togetherPage = await browser.newPage({
    viewport: { width: 1440, height: 960 },
    reducedMotion: "reduce",
  });
  try {
    await togetherPage.goto(`${app.origin}/#findings`);
    const row = togetherPage
      .locator(`main a[href="#finding/${finding.id}"]`)
      .first();
    await row.waitFor();
    await togetherPage.waitForLoadState("networkidle");
    // The first movement of the pointer lets the first agents' results be
    // read ahead of a visit. Those reads are over before these are counted.
    const ahead = togetherPage.waitForResponse((response) =>
      response.url().endsWith(`/api/runs/${run.id}?view=results`),
    );
    await togetherPage.mouse.move(1, 1);
    await ahead;
    await togetherPage.waitForLoadState("networkidle");
    const parts = [
      `/api/findings/${finding.id}/queue`,
      `/api/runs/${run.id}?view=results`,
      `/api/runs/${run.id}/logs?findingId=${finding.id}&limit=8`,
    ];
    const asked: string[] = [];
    togetherPage.on("request", (request) => {
      const url = new URL(request.url());
      if (parts.includes(url.pathname + url.search))
        asked.push(url.pathname + url.search);
    });
    let releaseFinding!: () => void;
    const release = new Promise<void>((resolve) => (releaseFinding = resolve));
    await togetherPage.route(`**${parts[0]}`, async (route) => {
      await release;
      await route.continue();
    });
    const evidence = Promise.all(
      parts
        .slice(1)
        .map((part) =>
          togetherPage.waitForRequest(
            (request) => request.url().endsWith(part),
            { timeout: 5000 },
          ),
        ),
    ).then(
      () => true,
      () => false,
    );
    await row.click();
    const startedWithFinding = await evidence;
    releaseFinding();
    await togetherPage.locator("h1[data-finding-title]").waitFor();
    await togetherPage.getByText("Steps to reproduce").first().waitFor();
    await togetherPage.waitForLoadState("networkidle");
    receipts.push({
      case: "finding reads together",
      startedWithFinding,
      asked,
    });
    await writeFile(
      `${output}/receipt.json`,
      JSON.stringify(receipts, null, 2),
    );
    assert.equal(startedWithFinding, true);
    assert.deepEqual([...asked].sort(), [...parts].sort());
  } finally {
    await togetherPage.close();
  }
  // Going back to a list, a finding or a run shows it as it was last read,
  // before the server answers again.
  const keptPage = await browser.newPage({
    viewport: { width: 1440, height: 960 },
    reducedMotion: "reduce",
  });
  try {
    await keptPage.goto(`${app.origin}/#findings`);
    const row = keptPage
      .locator(`main a[href="#finding/${finding.id}"]`)
      .first();
    await row.click();
    await keptPage.getByText("Steps to reproduce").first().waitFor();
    await keptPage.waitForLoadState("networkidle");
    await keptPage.goto(`${app.origin}/#runs`);
    const runRow = keptPage.locator(`a[href="#run/${run.id}"]`).first();
    await runRow.click();
    await keptPage.locator(".run-layout").waitFor();
    await keptPage.waitForLoadState("networkidle");
    // From here the server does not answer until each page has shown.
    let releaseReads!: () => void;
    const release = new Promise<void>((resolve) => (releaseReads = resolve));
    await keptPage.route("**/api/**", async (route) => {
      // This server has no workspace address, so the list learns whose
      // findings it shows from this read. A hosted page already knows.
      if (!route.request().url().endsWith("/api/findings/workspaces"))
        await release;
      await route.continue().catch(() => undefined);
    });
    const shown: Record<string, boolean> = {};
    const shows = (locator: ReturnType<typeof keptPage.locator>) =>
      locator.waitFor({ timeout: 3000 }).then(
        () => true,
        () => false,
      );
    await keptPage.goBack();
    await runRow.waitFor();
    await runRow.click();
    shown.run = await shows(keptPage.locator(".run-layout"));
    await keptPage.evaluate(() => {
      location.hash = "findings";
    });
    shown.list = await shows(row);
    await row.click();
    shown.finding = await shows(
      keptPage.getByText("Steps to reproduce").first(),
    );
    releaseReads();
    await keptPage.waitForLoadState("networkidle");
    receipts.push({ case: "kept pages", ...shown });
    await writeFile(
      `${output}/receipt.json`,
      JSON.stringify(receipts, null, 2),
    );
    assert.deepEqual(shown, { run: true, list: true, finding: true });
  } finally {
    await keptPage.close();
  }
  // Resting the pointer on a run link reads the run once, and opening it
  // soon after uses that read. Passing over a link quickly reads nothing.
  const preloadPage = await browser.newPage({
    viewport: { width: 1440, height: 960 },
    reducedMotion: "reduce",
  });
  try {
    await preloadPage.clock.install();
    await preloadPage.goto(`${app.origin}/#runs`);
    const row = preloadPage.locator(`a[href="#run/${run.id}"]`).first();
    await row.waitFor();
    await preloadPage.waitForLoadState("networkidle");
    // The first movement of the pointer lets the newest runs be read ahead of
    // a visit. That read is over before the link's own reads are counted.
    const ahead = preloadPage.waitForResponse(
      (response) => new URL(response.url()).pathname === `/api/runs/${run.id}`,
    );
    await preloadPage.mouse.move(1, 1);
    await ahead;
    await preloadPage.waitForLoadState("networkidle");
    const runReads: number[] = [];
    preloadPage.on("request", (request) => {
      if (new URL(request.url()).pathname === `/api/runs/${run.id}`)
        runReads.push(Date.now());
    });
    // A pause between driver calls must not turn a pass into a rest.
    await preloadPage.clock.pauseAt(Date.now() + 5000);
    const box = (await row.boundingBox())!;
    await preloadPage.mouse.move(box.x + 5, box.y + box.height / 2);
    // Leave just before the 100 ms rest that starts a preload.
    await preloadPage.clock.runFor(95);
    await preloadPage.mouse.move(box.x + 5, box.y - 200);
    await preloadPage.clock.runFor(300);
    const passedOver = runReads.length;
    const preload = async () => {
      const preloaded = preloadPage.waitForRequest(
        (request) => new URL(request.url()).pathname === `/api/runs/${run.id}`,
      );
      await row.hover();
      await preloadPage.clock.runFor(100);
      await preloaded;
    };
    await preload();
    const rested = runReads.length;
    await row.click();
    await preloadPage.locator(".run-layout").waitFor();
    await preloadPage.clock.runFor(100);
    await preloadPage.waitForLoadState("networkidle");
    receipts.push({
      case: "run preload",
      passedOver,
      rested,
      afterOpen: runReads.length,
    });
    await writeFile(
      `${output}/receipt.json`,
      JSON.stringify(receipts, null, 2),
    );
    assert.equal(passedOver, 0);
    assert.equal(rested, 1);
    assert.equal(runReads.length, 1);

    // Keep the pointer off the row so a new pointerover after navigation
    // cannot cancel the focus timer before it fires.
    await preloadPage.mouse.move(1, 1);
    await preloadPage.goBack();
    await row.waitFor();
    await preload();
    assert.equal(runReads.length, 2);
    await preloadPage.mouse.move(1, 1);
    await row.press("Enter");
    await preloadPage.locator(".run-layout").waitFor();
    await preloadPage.clock.runFor(100);
    await preloadPage.waitForLoadState("networkidle");
    assert.equal(runReads.length, 2);
  } finally {
    await preloadPage.close();
  }
  // Direct navigation from one finding to another must reset FindingView and attachment state.
  const evA = app.store.insert("evidence", {
    runId: run.id,
    phase: "explore",
    kind: "http",
    contextId: run.id,
    action: { method: "GET", url: "https://example.test/a" },
    observation: { status: 500, body: "boom-a" },
  });
  const evB = app.store.insert("evidence", {
    runId: run.id,
    phase: "explore",
    kind: "http",
    contextId: run.id,
    action: { method: "GET", url: "https://example.test/b" },
    observation: { status: 500, body: "boom-b" },
  });
  const findingA = app.store.insert("finding", {
    projectId: project.id,
    runId: run.id,
    title: "Attachment isolation alpha",
    status: "confirmed",
    severity: "high",
    surface: "https://example.test/a",
    expected: "200",
    actual: "500",
    steps: "GET /a",
    basis: "Must return 200",
    verification: "Verified",
    evidenceIds: [evA.id],
    fingerprint: "attach-isolation-a",
  });
  const findingB = app.store.insert("finding", {
    projectId: project.id,
    runId: run.id,
    title: "Attachment isolation beta",
    status: "confirmed",
    severity: "medium",
    surface: "https://example.test/b",
    expected: "200",
    actual: "500",
    steps: "GET /b",
    basis: "Must return 200",
    verification: "Verified",
    evidenceIds: [evB.id],
    fingerprint: "attach-isolation-b",
  });
  const isolationPage = await browser.newPage({
    viewport: { width: 1440, height: 960 },
    reducedMotion: "reduce",
  });
  try {
    await isolationPage.goto(`${app.origin}/#finding/${findingA.id}`);
    await isolationPage.getByText("Attachment isolation alpha").waitFor();
    await isolationPage
      .getByRole("button", { name: "Report attachments" })
      .click();
    await isolationPage
      .locator(".attachment-options [role=checkbox]")
      .first()
      .click();
    await isolationPage
      .getByRole("button", { name: "Save attachments" })
      .click();
    await isolationPage.getByText("Attachments saved.").waitFor();

    await isolationPage.evaluate((id) => {
      window.location.hash = `finding/${id}`;
    }, findingB.id);
    await isolationPage
      .locator("h1[data-finding-title]", {
        hasText: "Attachment isolation beta",
      })
      .waitFor();
    assert.equal(
      await isolationPage.getByText("Attachments saved.").isVisible(),
      false,
    );
    await isolationPage
      .getByRole("button", { name: "Report attachments" })
      .click();
    const putReq = isolationPage.waitForRequest(
      (req) =>
        req.url().includes(`/api/findings/${findingB.id}/attachments`) &&
        req.method() === "PUT",
    );
    await isolationPage
      .getByRole("button", { name: "Save attachments" })
      .click();
    const sent = JSON.parse((await putReq).postData() || "{}") as {
      attachments?: unknown[];
    };
    assert.deepEqual(sent.attachments, []);
  } finally {
    await isolationPage.close();
  }
} finally {
  await browser.close();
  await app.close();
  await rm(directory, { recursive: true, force: true });
}
