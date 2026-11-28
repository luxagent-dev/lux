// Real browser -> hosted handlers -> isolated PostgreSQL. Failures: stale searches,
// leaked reader state, lost filter drafts, unsafe closure, partial bulk success,
// duplicate writes on retry, and broken narrow layouts or dialog focus.
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Pool } from "pg";
import { chromium, webkit } from "playwright";
import { createLux } from "./local-server.ts";
import { seedRunState } from "./run-fixture.ts";
import { projectSchema, agentSchema } from "../src/domain.ts";
import { migrate } from "../scripts/migrate.ts";
import { PostgresStore } from "../src/postgres.ts";
import { hostedAPI, csrf, failure } from "../src/hosted-api.ts";
import { checkPage } from "./ui-audit.ts";
const url = process.env.LUX_TEST_DATABASE_URL;
assert(url && new URL(url).pathname.startsWith("/lux_test_"));
const admin = new Pool({ connectionString: url });
const schema = `inbox_${randomUUID().replaceAll("-", "")}`;
await admin.query(`CREATE SCHEMA ${schema}`);
const scoped = new URL(url);
scoped.searchParams.set("options", `-c search_path=${schema}`);
const pool = new Pool({ connectionString: scoped.href });
await migrate(pool);
const reader = `user_${randomUUID()}`,
  owner = `clerk:${reader}`;
const store = new PostgresStore(owner, pool);
const directory = await mkdtemp(join(tmpdir(), "lux-inbox-"));
process.env.OPENAI_API_KEY = "offline-synthetic";
process.env.LUX_CSRF_SECRET = randomBytes(32).toString("hex");
const app = await createLux({ directory, worker: false, port: 0 });
process.env.APP_ORIGIN = app.origin;
const engine = process.env.LUX_INBOX_BROWSER === "webkit" ? webkit : chromium;
const browser = await engine.launch();
const output = `test-results/finding-inbox${process.env.LUX_INBOX_BROWSER === "webkit" ? "-webkit" : ""}`;
await mkdir(output, { recursive: true });
const reports: unknown[] = [];
const receipts: string[] = [];
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
let failAssignment = "",
  failSearch = false;
const updates: string[] = [];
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
  execFileSync("ffmpeg", [
    "-hide_banner",
    "-loglevel",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=0x333333:s=480x320:d=2",
    "-pix_fmt",
    "yuv420p",
    "-y",
    join(directory, "clip.mp4"),
  ]);
  const clip = await readFile(join(directory, "clip.mp4"));
  const evidence = app.store.insert("evidence", {
    runId: run.id,
    phase: "explore",
    kind: "agent_artifact",
    contextId: run.id,
    action: { action: "Checkout recording" },
    observation: {
      hasRecording: true,
      recording: { mediaType: "video/mp4", data: clip.toString("base64") },
    },
  });
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  const titles = [
    "Discount prevents customers from placing an order",
    "Saved address disappears during checkout",
    "Order history shows the wrong total",
  ];
  const findings = titles.map((title, i) =>
    app.store.insert("finding", {
      projectId: project.id,
      runId: run.id,
      title,
      surface: `https://fieldwork.example/${i === 2 ? "orders/1042" : "checkout"}`,
      impact: [
        "Removing a discount leaves checkout blocked, even when the cart is valid.",
        "Returning customers have to enter their delivery address again.",
        "The order summary shows the total before the discount was applied.",
      ][i],
      suggestedFix: "Use the saved checkout values when validating the order.",
      severity: i === 0 ? "high" : "medium",
      expected: "The saved checkout values are retained.",
      actual: "Checkout rejects the saved values.",
      steps: "Open checkout, change the saved values, and place the order.",
      basis: "Checkout permits changing these values.",
      verification: "Reproduced in a fresh session.",
      status: "confirmed",
      evidenceIds: [evidence.id],
      fingerprint: `inbox-${i}`,
    }),
  );
  for (const [index, finding] of findings.entries()) {
    const created = new Date(index === 2 ? yesterday : Date.now());
    created.setHours(
      index === 0 ? 10 : index === 1 ? 9 : 16,
      index === 0 ? 29 : index === 1 ? 42 : 18,
      0,
      0,
    );
    app.store.db
      .prepare(
        "UPDATE records SET data=json_set(data,'$.createdAt',?,'$.updatedAt',?) WHERE id=?",
      )
      .run(created.toISOString(), created.toISOString(), finding.id);
  }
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
    const updating = req.method === "PUT" && path.endsWith("/queue");
    if (updating) updates.push(path);
    if (
      (failSearch && path.endsWith("/search")) ||
      (updating && path.includes(failAssignment) && failAssignment)
    ) {
      failSearch = false;
      failAssignment = "";
      response = Response.json(
        { error: "Temporarily unavailable." },
        { status: 503 },
      );
    } else {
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
    }
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  for (const width of process.env.LUX_INBOX_BEFORE
    ? [390, 1440]
    : [390, 1440, 320]) {
    await pool.query(
      "UPDATE lux_records SET data=data - 'readBy' - 'assigneeId' - 'queueState' - 'priority' WHERE owner=$1 AND kind='finding'",
      [owner],
    );
    const page = await browser.newPage({
      viewport: { width, height: 960 },
      colorScheme: "dark",
      reducedMotion: "reduce",
    });
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(app.origin + "/#findings");
    await page.getByText(titles[0]!, { exact: true }).first().waitFor();
    if (process.env.LUX_INBOX_BEFORE) {
      await page.screenshot({
        path: `${output}/before-${width}.png`,
        fullPage: true,
      });
      await page.close();
      continue;
    }
    await page
      .getByRole("heading", { name: "All findings", exact: true })
      .waitFor();
    assert.equal(
      await page
        .getByRole("button", { name: "Create agent", exact: true })
        .count(),
      0,
    );
    assert.equal(
      await page.getByLabel("Filter by project", { exact: true }).count(),
      1,
    );
    assert.equal(
      await page.evaluate(
        () => document.documentElement.scrollWidth > innerWidth,
      ),
      false,
    );
    const audit = async (state: string) => {
      const report = await checkPage(page, policy);
      reports.push({ width, state, ...report });
      await writeFile(
        `${output}/ui-report.json`,
        JSON.stringify(reports, null, 2),
      );
      await page.screenshot({
        path: `${output}/${state.toLowerCase()}-${width}.png`,
        fullPage: true,
      });
      // Preserve unresolved findings. For modal-layer contrast only, require an
      // opaque measured color pair and unobstructed hit testing; never suppress
      // a measured violation or another incomplete check.
      const resolved = new Set<string>();
      const contrastProof = [];
      for (const finding of report.findings) {
        if (finding.rule !== "text-contrast" || finding.status !== "unresolved")
          continue;
        const proof = await page.locator(finding.selector).evaluate((el) => {
          const style = getComputedStyle(el),
            rect = el.getBoundingClientRect();
          const top = document.elementFromPoint(
            rect.left + Math.min(40, rect.width / 2),
            rect.top + Math.min(10, rect.height / 2),
          );
          const colors = [style.color, style.backgroundColor].map((c) =>
            c.match(/[\d.]+/g)!.map(Number),
          );
          const opaque = colors.every((c) => c.length === 3 || c[3] === 1);
          const luminance = (c: number[]) =>
            c
              .slice(0, 3)
              .map((v) => {
                v /= 255;
                return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
              })
              .reduce((a, v, i) => a + v * [0.2126, 0.7152, 0.0722][i]!, 0);
          const [a, b] = colors.map(luminance);
          let normal = true;
          for (let node: Element | null = el; node; node = node.parentElement) {
            const x = getComputedStyle(node);
            if (
              x.opacity !== "1" ||
              x.filter !== "none" ||
              x.mixBlendMode !== "normal"
            )
              normal = false;
          }
          return {
            foreground: style.color,
            background: style.backgroundColor,
            opaque,
            normal,
            unobstructed: top === el || (!!top && el.contains(top)),
            ratio: (Math.max(a!, b!) + 0.05) / (Math.min(a!, b!) + 0.05),
          };
        });
        assert(
          proof.opaque &&
            proof.normal &&
            proof.unobstructed &&
            proof.ratio >= 4.5,
          JSON.stringify(proof),
        );
        contrastProof.push({ selector: finding.selector, ...proof });
        resolved.add(finding.selector);
      }
      await writeFile(
        `${output}/contrast-${state.toLowerCase()}-${width}.json`,
        JSON.stringify(contrastProof, null, 2),
      );
      assert.deepEqual(
        report.findings.filter((f) => !resolved.has(f.selector)),
        [],
        `${width}: ${state}`,
      );
    };
    await audit("Default");
    await page.screenshot({
      path: `${output}/after-${width}.png`,
      fullPage: true,
    });
    await page.locator(".bug-feed-day summary").first().press("Enter");
    assert.equal(
      await page.getByText(titles[0]!, { exact: true }).isVisible(),
      false,
    );
    await page.locator(".bug-feed-day summary").first().press("Enter");
    await page.getByRole("button", { name: "Filters", exact: true }).click();
    const severity = page.getByLabel("Filter by severity", { exact: true });
    await severity.click();
    await page.getByRole("option", { name: "High", exact: true }).click();
    await audit("Filters");
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Filters", exact: true }).click();
    assert.equal(await severity.innerText(), "All severities");
    await severity.click();
    await page.getByRole("option", { name: "High", exact: true }).click();
    await page
      .getByRole("button", { name: "Apply filters", exact: true })
      .click();
    await page
      .getByRole("button", { name: "Remove severity filter", exact: true })
      .waitFor();
    await page.waitForFunction(
      () => document.querySelectorAll(".bug-feed-item").length === 1,
    );
    await page
      .getByRole("button", { name: "Remove severity filter", exact: true })
      .click();
    await page.waitForFunction(
      () => document.querySelectorAll(".bug-feed-item").length === 3,
    );
    const first = page.locator(`[data-finding-id="${findings[0]!.id}"]`);
    await first
      .getByRole("button", { name: "Watch reproduction", exact: true })
      .click();
    await page
      .getByRole("dialog", { name: "Reproduction", exact: true })
      .waitFor();
    await page
      .getByLabel("Bug reproduction recording")
      .evaluate(async (v: HTMLVideoElement) => {
        await v.play();
      });
    await page.waitForFunction(
      () => document.querySelector("video")!.currentTime > 0,
    );
    await page.locator("video").evaluate((v: HTMLVideoElement) => v.pause());
    await audit("Reproduction");
    await page
      .getByRole("dialog")
      .getByRole("button", { name: "Close", exact: true })
      .click();
    await first
      .getByRole("button", { name: "Watch reproduction", exact: true })
      .evaluate(
        (e) =>
          new Promise<void>((resolve, reject) => {
            const start = performance.now();
            const check = () => {
              if (e === document.activeElement) resolve();
              else if (performance.now() - start > 3000)
                reject(new Error("Reproduction trigger did not regain focus"));
              else requestAnimationFrame(check);
            };
            check();
          }),
      );
    await page.waitForFunction(
      (id) =>
        document
          .querySelector(`[data-finding-id="${id}"]`)
          ?.getAttribute("data-read") === "true",
      findings[0]!.id,
    );
    assert((await store.get("finding", findings[0]!.id)).readBy?.[reader]);
    assert.equal(
      (await store.get("finding", findings[0]!.id)).queueState,
      undefined,
    );
    await page.getByRole("button", { name: "Filters", exact: true }).click();
    await page
      .getByRole("checkbox", { name: "Unread only", exact: true })
      .check();
    await page
      .getByRole("button", { name: "Apply filters", exact: true })
      .click();
    await page.waitForFunction(
      () => document.querySelectorAll(".bug-feed-item").length === 2,
    );
    await page
      .locator(`[data-finding-id="${findings[1]!.id}"]`)
      .getByRole("button", { name: "Watch reproduction", exact: true })
      .click();
    await page
      .getByRole("dialog", { name: "Reproduction", exact: true })
      .waitFor();
    await page.waitForFunction(
      () => document.querySelectorAll(".bug-feed-item").length === 1,
    );
    assert(
      await page
        .getByRole("dialog", { name: "Reproduction", exact: true })
        .isVisible(),
    );
    await page
      .getByRole("dialog")
      .getByRole("button", { name: "Close", exact: true })
      .click();
    await page.waitForFunction(
      () =>
        document.activeElement?.getAttribute("aria-label") ===
        "Search findings",
    );
    await page
      .getByRole("button", { name: "Remove unread filter", exact: true })
      .click();
    await page.waitForFunction(
      () => document.querySelectorAll(".bug-feed-item").length === 3,
    );
    const forbidden = await page.request.put(
      `${app.origin}/api/findings/${findings[0]!.id}/queue`,
      { data: { state: "fixed" } },
    );
    assert.equal(forbidden.status(), 409);
    await page.getByRole("button", { name: "Reviewed", exact: true }).click();
    await page
      .getByText("No reviewed findings yet.", { exact: true })
      .waitFor();
    await page.getByRole("button", { name: "All", exact: true }).click();
    await page.getByText(titles[0]!, { exact: true }).first().waitFor();
    await page
      .getByRole("button", { name: "Needs review", exact: true })
      .click();
    await page.getByText(titles[0]!, { exact: true }).first().waitFor();

    if (width <= 900) {
      await page.getByRole("button", { name: "Options", exact: true }).click();
      await page
        .getByRole("button", { name: "Select findings", exact: true })
        .click();
    } else
      await page.getByRole("button", { name: "Select", exact: true }).click();
    await page.getByLabel(`Select ${titles[0]}`, { exact: true }).check();
    await page.getByLabel(`Select ${titles[1]}`, { exact: true }).check();
    failAssignment = findings[1]!.id;
    const before = updates.length;
    await page.getByRole("button", { name: "Assign", exact: true }).click();
    await page.getByLabel("Assignee", { exact: true }).click();
    await page
      .getByRole("option", { name: "Workspace owner", exact: true })
      .click();
    await page
      .getByRole("button", { name: "Save changes", exact: true })
      .click();
    await page.getByText(/1 updated.*1 could not/).waitFor();
    assert.equal(
      (await store.get("finding", findings[0]!.id)).assigneeId,
      reader,
    );
    assert.equal(
      (await store.get("finding", findings[1]!.id)).assigneeId,
      undefined,
    );
    await page
      .getByRole("button", { name: "Retry failed", exact: true })
      .click();
    await page.waitForFunction(
      () => !document.querySelector('[role="dialog"]'),
    );
    assert.equal(
      (await store.get("finding", findings[1]!.id)).assigneeId,
      reader,
    );
    assert.equal(updates.length - before, 3);
    await page.locator("summary").filter({ hasText: "Yesterday" }).click();
    await page.getByLabel(`Select ${titles[2]}`, { exact: true }).check();
    await page.getByRole("button", { name: "Mark read", exact: true }).click();
    await page.waitForFunction(
      (id) =>
        document
          .querySelector(`[data-finding-id="${id}"]`)
          ?.getAttribute("data-read") === "true",
      findings[2]!.id,
    );
    assert((await store.get("finding", findings[2]!.id)).readBy?.[reader]);
    assert.equal(
      (await store.get("finding", findings[2]!.id)).queueState,
      undefined,
    );
    await page.getByRole("button", { name: "Done", exact: true }).click();
    failSearch = true;
    await page
      .getByRole("searchbox", { name: "Search findings", exact: true })
      .fill("missing");
    await page.getByText("Temporarily unavailable.", { exact: true }).waitFor();
    await page
      .getByRole("button", { name: "Retry findings", exact: true })
      .click();
    await page
      .getByText("No findings match these filters.", { exact: true })
      .waitFor();
    await page
      .getByRole("button", { name: "Clear search and filters", exact: true })
      .click();
    await page.getByText(titles[0]!, { exact: true }).first().waitFor();
    await first.getByRole("button", { name: "Manage", exact: true }).click();
    await audit("Manage");
    assert(
      await page
        .getByRole("button", { name: "Save changes", exact: true })
        .isDisabled(),
    );
    await page.getByLabel("Priority", { exact: true }).click();
    await page.getByRole("option", { name: "High", exact: true }).click();
    await store.update("finding", findings[0]!.id, { assigneeId: undefined });
    await page
      .getByRole("button", { name: "Save changes", exact: true })
      .click();
    await page.getByRole("dialog").waitFor({ state: "hidden" });
    assert.equal(
      (await store.get("finding", findings[0]!.id)).assigneeId,
      undefined,
    );
    assert.equal(
      (await store.get("finding", findings[0]!.id)).queueState,
      undefined,
    );

    assert.deepEqual(errors, []);
    receipts.push(
      `${width}px: real hosted filtering, playback, read persistence, draft cancellation, partial bulk failure and retry, search recovery, layout and focus passed.`,
    );
    await page.close();
  }
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify(
      {
        passed: true,
        command:
          "LUX_TEST_DATABASE_URL=disposable node --import ./test/offline-openai.ts test/finding-inbox-browser.ts",
        source:
          "Browser to real hosted handlers and isolated PostgreSQL; synthetic recording; no paid providers.",
        receipts,
      },
      null,
      2,
    ),
  );
} finally {
  await browser.close();
  await app.close();
  await pool.end();
  await admin.query(`DROP SCHEMA ${schema} CASCADE`);
  await admin.end();
  await rm(directory, { recursive: true, force: true });
}
