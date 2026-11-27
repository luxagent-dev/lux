// Browser -> hostedAPI -> real PostgreSQL -> diagnostics. External services and
// authentication are synthetic; API tenancy/scope checks run in run-diagnostics.test.ts.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { randomBytes, randomUUID } from "node:crypto";
import { chromium } from "playwright";
import type { RequestListener } from "node:http";
import { Pool } from "pg";
import { database, PostgresStore } from "../src/postgres.ts";
import { migrate } from "../scripts/migrate.ts";
import { hostedAPI, failure } from "../src/hosted-api.ts";
import { projectSchema, agentSchema } from "../src/domain.ts";
import { createLux } from "./local-server.ts";

const url = process.env.LUX_TEST_DATABASE_URL;
assert(
  url,
  "Set LUX_TEST_DATABASE_URL to a disposable lux_test_* PostgreSQL database.",
);
assert.match(new URL(url).pathname, /^\/lux_test_[a-z0-9_]+$/);
const schema = `diagnostic_ui_${randomUUID().replaceAll("-", "")}`;
const admin = new Pool({ connectionString: url });
await admin.query(`CREATE SCHEMA ${schema}`);
const isolated = new URL(url);
isolated.searchParams.set("options", `-c search_path=${schema}`);
process.env.DATABASE_URL = isolated.toString();
process.env.LUX_ENCRYPTION_KEY = randomBytes(32).toString("base64");
const pool = database();
const directory = await mkdtemp(join(tmpdir(), "lux-diagnostic-ui-"));
const app = await createLux({ directory, worker: false, port: 0 });
const browser = await chromium.launch();
const output = "test-results/observability/ui";
await mkdir(output, { recursive: true });
const owner = `clerk:diagnostic_ui_${randomUUID()}`;
const store = new PostgresStore(owner);
const original = app.server.listeners("request")[0] as RequestListener;
const reports: unknown[] = [];
const errors: string[] = [];
const lintBin = execFileSync(
  "npm",
  ["exec", "--yes", "--package=lintapple@0.1.17", "--", "which", "lintapple"],
  { encoding: "utf8" },
).trim();
const { checkPage } = await import(
  resolve(dirname(realpathSync(lintBin)), "../src/index.js")
);
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
try {
  await migrate(pool);
  const project = app.store.insert(
    "project",
    projectSchema.parse({
      name: "Documentation check",
      origin: "https://example.test",
    }),
  );
  const agent = app.store.insert(
    "agent",
    agentSchema.parse({
      projectId: project.id,
      name: "Sign-in check",
      task: "Check sign-in",
    }),
  );
  let run = await app.runner.startRun(agent.id);
  run = app.store.update("run", run.id, {
    state: "blocked",
    error: "Worker stopped during run-step.",
    sessionId: "session-ui",
  });
  run = { ...run, createdAt: new Date(Date.now() - 6 * 60000).toISOString() };
  for (const [kind, record] of [
    ["project", project],
    ["agent", agent],
    ["run", run],
  ] as const)
    await pool.query(
      "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,$2,$3,$4)",
      [owner, kind, record.id, JSON.stringify(record)],
    );
  await pool.query(
    "INSERT INTO lux_jobs(run_id,owner,token_hash,token_box,state,attempt_id,machine_id,started_at,heartbeat_at,expires_at,error) VALUES($1,$2,'test-hash','test-box','active',$3,'worker-ui',now()-interval '5 minutes',now()-interval '4 minutes',now()+interval '1 hour','Worker process failed during run-step.')",
    [run.id, owner, randomUUID()],
  );
  await pool.query(
    "INSERT INTO lux_sessions(session_id,run_id,owner,phase) VALUES('session-ui',$1,$2,'explore')",
    [run.id, owner],
  );
  app.server.removeAllListeners("request");
  app.server.on("request", async (req, res) => {
    const path = new URL(req.url || "/", app.origin).pathname;
    if (!path.startsWith("/api/runs/")) return original(req, res);
    let response;
    try {
      response = await hostedAPI(
        new Request(app.origin + req.url),
        owner,
        undefined,
        store,
      );
    } catch (error) {
      response = failure(error);
    }
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  for (const width of [390, 1440])
    for (const theme of ["light", "dark"] as const) {
      const page = await browser.newPage({
        viewport: { width, height: 960 },
        colorScheme: theme,
      });
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(`${app.origin}/#run/${run.id}`);
      await page
        .getByRole("button", { name: "Run details", exact: true })
        .click();
      const diagnostic = page.getByRole("region", { name: "Run diagnostics" });
      await diagnostic.waitFor();
      assert.equal(
        await page.locator("html").getAttribute("data-mode"),
        "dark",
      );
      assert.match(await diagnostic.innerText(), /Pending/);
      assert.match(await diagnostic.innerText(), /No worker heartbeat/);
      const download = page.waitForEvent("download");
      await diagnostic
        .getByRole("link", { name: "Export diagnostics" })
        .click();
      const exported = await download;
      const filename = `${output}/diagnostics-${width}-${theme}.json`;
      await exported.saveAs(filename);
      const result = JSON.parse(await readFile(filename, "utf8"));
      assert.equal(result.runId, run.id);
      assert.equal(result.cleanup.state, "pending");
      const correlation = diagnostic.getByRole("button", {
        name: "Correlation IDs",
      });
      await correlation.focus();
      await page.keyboard.press("Enter");
      await diagnostic
        .getByText(run.id.replaceAll("-", ""), { exact: true })
        .waitFor();
      await page.waitForFunction(() =>
        document
          .getAnimations()
          .filter(
            (animation) =>
              animation.effect?.getTiming().iterations !== Infinity,
          )
          .every((animation) => animation.playState === "finished"),
      );
      const report = await checkPage(page, policy);
      reports.push({
        width,
        theme: "dark",
        systemColorScheme: theme,
        state: "blocked",
        report,
      });
      await page.screenshot({
        path: `${output}/blocked-${width}-${theme}.png`,
        fullPage: true,
      });
      assert.equal(await correlation.getAttribute("aria-expanded"), "true");
      await correlation.focus();
      await page.keyboard.press("Enter");
      assert.equal(await correlation.getAttribute("aria-expanded"), "false");
      if (width === 1440) {
        await page.evaluate(() => {
          document.body.style.zoom = "2";
        });
        const bounds = await diagnostic.boundingBox();
        assert(
          bounds && bounds.x >= 0 && bounds.x + bounds.width <= width + 1,
          "Diagnostics must fit at 200% zoom",
        );
      }
      await page.close();
    }
  await store.query(
    "UPDATE lux_jobs SET state='retired',compute_stopped_at=now(),error=NULL WHERE run_id=$1",
    [run.id],
  );
  await store.query("UPDATE lux_sessions SET closed=true WHERE run_id=$1", [
    run.id,
  ]);
  await store.update("run", run.id, { state: "stopped" });
  for (const width of [390, 1440])
    for (const theme of ["light", "dark"] as const) {
      const page = await browser.newPage({
        viewport: { width, height: 960 },
        colorScheme: theme,
      });
      await page.goto(`${app.origin}/#run/${run.id}`);
      await page
        .getByRole("button", { name: "Run details", exact: true })
        .click();
      const diagnostic = page.getByRole("region", { name: "Run diagnostics" });
      await diagnostic.getByText("Confirmed", { exact: true }).waitFor();
      assert(
        !(await diagnostic
          .innerText()
          .then((text) => text.includes("No worker heartbeat"))),
      );
      reports.push({
        width,
        theme: "dark",
        systemColorScheme: theme,
        state: "stopped",
        report: await checkPage(page, policy),
      });
      await page.screenshot({
        path: `${output}/stopped-${width}-${theme}.png`,
        fullPage: true,
      });
      await page.close();
    }
  const blocker =
    "Stripe Docs could not be opened after two attempts. No product behavior was verified.";
  const ended = await store.insert("run", {
    ...run,
    state: "blocked",
    execution: "openai_hosted",
    snapshot: {
      ...run.snapshot,
      agent: { ...run.snapshot.agent, mode: "vanilla" },
    },
    sessionId: "session-native-blocked",
    sessionCreating: false,
    completedAt: new Date().toISOString(),
    blockers: [blocker],
    error: blocker,
    stopReason: "Testing blocked",
    vanillaResult: `Blocked: ${blocker}`,
  });
  await store.query(
    "INSERT INTO lux_sessions(session_id,run_id,owner,closed) VALUES('session-native-blocked',$1,$2,true)",
    [ended.id, owner],
  );
  for (const width of [390, 1440]) {
    const page = await browser.newPage({ viewport: { width, height: 960 } });
    await page.goto(`${app.origin}/#run/${ended.id}`);
    await page
      .getByRole("heading", { name: "Testing blocked", exact: true })
      .waitFor();
    await page
      .getByRole("button", { name: "Run again", exact: true })
      .waitFor();
    assert.equal(
      await page.getByRole("button", { name: "Resume", exact: true }).count(),
      0,
    );
    assert.equal(
      await page.getByRole("button", { name: "Stop", exact: true }).count(),
      0,
    );
    assert.match(
      await page.locator("main").innerText(),
      /No product behavior was verified/,
    );
    await page
      .getByRole("button", { name: "Run details", exact: true })
      .click();
    await page
      .getByRole("region", { name: "Run diagnostics" })
      .getByText("Confirmed", { exact: true })
      .waitFor();
    reports.push({
      width,
      state: "blocked_after_cleanup",
      report: await checkPage(page, policy),
    });
    await page.screenshot({
      path: `${output}/blocked-after-cleanup-${width}.png`,
      fullPage: true,
    });
    await page.close();
  }
  assert.deepEqual(errors, []);
  await writeFile(`${output}/lintapple.json`, JSON.stringify(reports, null, 2));
  const findings = reports.flatMap((entry: any) => entry.report.findings || []);
  assert.equal(findings.length, 0, JSON.stringify(findings, null, 2));
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify(
      {
        passed: true,
        command: "node test/diagnostics-browser.ts",
        widths: [390, 1440],
        themes: ["dark"],
        systemColorSchemes: ["light", "dark"],
        states: ["blocked", "stopped", "blocked_after_cleanup"],
        database: "PostgreSQL",
        paidCalls: 0,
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
