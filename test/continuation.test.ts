import { historicalWorker } from "./historical-worker.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, readdir, mkdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { database, PostgresStore } from "../src/postgres.ts";
import {
  enqueue as nativeEnqueue,
  continueRun,
  usageLedger,
} from "../src/hosted-runs.ts";
import { hostedAPI, failure } from "../src/hosted-api.ts";
import { createLux } from "./local-server.ts";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { workerAPI } from "../src/worker-api.ts";
import { seal, unseal } from "../src/secrets.ts";
import {
  agentSchema,
  projectSchema,
  continuationSchema,
} from "../src/domain.ts";
import { runLimits, runCostLimit } from "../src/run-limits.ts";
import { recordModelUsage, runCost } from "../src/costs.ts";
import { enforceCostBudget } from "../src/worker-api.ts";
import { settleReservation } from "../src/account-allowances.ts";
import { Runner } from "../src/runner.ts";
import { callCustomerTool } from "../src/customer-mcp.ts";
import { WORKER_PROTOCOL } from "../src/worker-protocol.ts";

test("continuation rejects invalid allowances", () => {
  const body = {
    requestId: randomUUID(),
    expectedContinuation: 0,
    additionalActions: 10,
    additionalMinutes: 5,
  };
  for (const patch of [
    { additionalActions: 0 },
    { additionalActions: 1001 },
    { additionalMinutes: 1441 },
    { additionalMinutes: 1.5 },
    { expectedContinuation: -1 },
    { maxCostCents: 0 },
    { maxCostCents: 100001 },
    { maxCostCents: 1.5 },
    { scope: "/*" },
  ])
    assert.throws(() => continuationSchema.parse({ ...body, ...patch }));
});

test("continuation accepts an approved total ceiling without adding a default", () => {
  const body = {
    requestId: randomUUID(),
    expectedContinuation: 0,
    additionalActions: 10,
    additionalMinutes: 5,
  };
  assert.equal(continuationSchema.parse(body).maxCostCents, undefined);
  assert.equal(
    continuationSchema.parse({ ...body, maxCostCents: 200 }).maxCostCents,
    200,
  );
});

test(
  "continuation preserves progress, reserves once, replaces the worker and enforces all admission gates",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async () => {
    const url = process.env.LUX_TEST_DATABASE_URL!;
    assert.match(new URL(url).pathname, /^\/lux_test_/);
    const admin = new Pool({ connectionString: url });
    const schema = `continuation_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE SCHEMA ${schema}`);
    const isolated = new URL(url);
    isolated.searchParams.set("options", `-c search_path=${schema}`);
    process.env.DATABASE_URL = isolated.toString();
    for (const key of [
      "APP_ORIGIN",
      "LUX_CSRF_SECRET",
      "NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY",
      "CLERK_SECRET_KEY",
      "CLERK_WEBHOOK_SIGNING_SECRET",
      "CRON_SECRET",
    ])
      process.env[key] = "test";
    assert(
      process.env.S3_BUCKET && process.env.AWS_REGION,
      "Configure the test evidence bucket and region.",
    );
    process.env.APP_ORIGIN = "https://lux.test";
    process.env.LUX_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
    const pool = database();
    const store = new PostgresStore("clerk:continuation");
    try {
      for (const file of (
        await readdir(new URL("../migrations/", import.meta.url))
      )
        .filter((f) => f.endsWith(".sql"))
        .sort())
        await pool.query(
          await readFile(
            new URL(`../migrations/${file}`, import.meta.url),
            "utf8",
          ),
        );
      await store.query(
        "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
        [store.owner, seal("sk-test-continuation", `${store.owner}:openai`)],
      );
      const project = await store.insert(
        "project",
        projectSchema.parse({
          name: "Continue",
          origin: "https://example.com",
        }),
      );
      const agent = await store.insert(
        "agent",
        agentSchema.parse({
          mode: "first",
          projectId: project.id,
          name: "Original scope",
          model: "gpt-6-luna",
          maxCostCents: 100,
          task: "Test the saved scope.",
          maxActions: 1000,
          maxMinutes: 2,
        }),
      );
      const run = await enqueue(store, agent.id);
      const oldJob = (
        await store.query("SELECT * FROM lux_jobs WHERE run_id=$1", [run.id])
      ).rows[0];
      const oldToken = unseal(oldJob.token_box, run.id);
      await store.update("run", run.id, {
        state: "stopped",
        actions: 1000,
        toolCalls: 4000,
        stopReason: "Run limit reached",
        sessionId: "old-session",
        explorerSessionId: "old-session",
      });
      await store.query(
        "UPDATE lux_jobs SET state='retired',machine_id='old-worker',started_at=now()-interval '2 minutes',compute_stopped_at=now() WHERE run_id=$1",
        [run.id],
      );
      await settleReservation(store, run.id, oldJob.attempt_id);
      await store.query(
        "INSERT INTO lux_sessions(session_id,run_id,owner,closed) VALUES('old-session',$1,$2,true)",
        [run.id, store.owner],
      );
      // Failure cases: unknown usage or price permits spending, a new ceiling
      // resets prior costs, retries reserve twice, or saved evidence is lost.
      await store.query(
        "UPDATE lux_reservations SET machine_started_at=now()-interval '2 minutes',machine_stopped_at=now(),worker_estimated_usd_micros=1029 WHERE run_id=$1",
        [run.id],
      );
      await recordModelUsage(
        store,
        run,
        oldJob.attempt_id,
        "old-session",
        "__session__",
        "idle",
        {
          input_tokens: 12000000,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens: 0,
          output_tokens_details: { reasoning_tokens: 0 },
          total_tokens: 12000000,
        },
      );
      async function retireCurrentAttempt() {
        await store.query(
          "UPDATE lux_jobs SET state='retired',started_at=COALESCE(started_at,now()),compute_stopped_at=now() WHERE run_id=$1",
          [run.id],
        );
        await store.query(
          "UPDATE lux_reservations SET machine_started_at=COALESCE(machine_started_at,now()),machine_stopped_at=now() WHERE run_id=$1 AND settled_at IS NULL",
          [run.id],
        );
      }
      const pendingRequest = randomUUID();
      await store.query("INSERT INTO lux_rpc VALUES($1,$2,'started',NULL)", [
        run.id,
        pendingRequest,
      ]);
      // A lost control response is not an unknown product write. Actual tool
      // writes and model creation must still prevent a new worker allocation.
      await store.beginCall(run.id, "explore:old-session", "unfinished-write");
      await assert.rejects(
        continueRun(store, run.id, {
          requestId: randomUUID(),
          expectedContinuation: 0,
          additionalActions: 20,
          additionalMinutes: 5,
        }),
        /tool call has an unknown result/,
      );
      await store.finishCall(
        run.id,
        "explore:old-session",
        "unfinished-write",
        { success: false, error: "No operation performed" },
      );
      const coverage = await store.insert("coverage", {
        runId: run.id,
        key: "unfinished",
        description: "Saved work",
        status: "planned",
        evidenceIds: [],
      });
      const body = {
        requestId: randomUUID(),
        expectedContinuation: 0,
        additionalActions: 20,
        additionalMinutes: 5,
        maxCostCents: 200,
      };
      const initialUsage = await usageLedger(store);
      async function unchanged() {
        assert.equal(
          (await usageLedger(store)).reservedCents,
          initialUsage.reservedCents,
        );
        assert.equal((await store.get("run", run.id)).state, "stopped");
      }
      for (const patch of [
        { uncertainWrite: true },
        { sessionCreating: true },
      ]) {
        await store.update("run", run.id, patch);
        await assert.rejects(continueRun(store, run.id, body), /unknown/);
        await store.update("run", run.id, {
          uncertainWrite: false,
          sessionCreating: false,
        });
        await unchanged();
      }
      await store.query(
        "UPDATE lux_jobs SET state='retiring' WHERE run_id=$1",
        [run.id],
      );
      await assert.rejects(continueRun(store, run.id, body), /worker removal/);
      await store.query("UPDATE lux_jobs SET state='retired' WHERE run_id=$1", [
        run.id,
      ]);
      await store.query("UPDATE lux_sessions SET closed=false");
      await assert.rejects(continueRun(store, run.id, body), /session cleanup/);
      await store.query("UPDATE lux_sessions SET closed=true");
      await store.beginCall(run.id, "explore:old-session", "unknown");
      await assert.rejects(continueRun(store, run.id, body), /unknown result/);
      await store.finishCall(run.id, "explore:old-session", "unknown", {
        success: false,
        error: "No operation performed",
      });
      const resource = await store.insert("resource", {
        runId: run.id,
        phase: "explore",
        identity: "test",
        contextId: randomUUID(),
        label: "Old resource",
        method: "DELETE",
        url: "/record",
        verifyUrl: "/record",
        absentStatus: 404,
        state: "failed",
      });
      await assert.rejects(
        continueRun(store, run.id, body),
        /Resource cleanup/,
      );
      await store.update("resource", resource.id, { state: "complete" });
      const priorCost = await runCost(store, await store.get("run", run.id));
      assert.equal(priorCost.meteringUnknown, false);
      // A continuation holds only its raised limit above recorded cost.
      const continuationHold =
        body.maxCostCents - Math.ceil(priorCost.totalEstimatedMicros / 10000);
      assert(
        priorCost.totalEstimatedMicros >
          run.snapshot.agent.maxCostCents * 10000,
      );
      for (const state of ["unknown", "pending"]) {
        await store.query(
          "UPDATE lux_model_usage SET state=$2 WHERE run_id=$1",
          [run.id, state],
        );
        await assert.rejects(
          continueRun(store, run.id, body),
          /cost.*not complete/i,
        );
        await unchanged();
      }
      await store.query(
        "UPDATE lux_model_usage SET state='estimated' WHERE run_id=$1",
        [run.id],
      );
      await assert.rejects(
        continueRun(store, run.id, { ...body, maxCostCents: 100 }),
        /above recorded cost/i,
      );
      await assert.rejects(
        continueRun(store, run.id, { ...body, maxCostCents: 90 }),
        /cannot be lower/i,
      );
      await store.query(
        "UPDATE lux_reservations SET worker_estimated_usd_micros=NULL,worker_nanos_per_second=NULL WHERE run_id=$1",
        [run.id],
      );
      await assert.rejects(
        continueRun(store, run.id, body),
        /cost.*not complete/i,
      );
      await store.query(
        "UPDATE lux_reservations SET worker_estimated_usd_micros=1029,worker_nanos_per_second=8570 WHERE run_id=$1",
        [run.id],
      );
      await unchanged();
      await store.update("run", run.id, { prepaidBudgetCents: 100 });
      await assert.rejects(continueRun(store, run.id, body), /fixed budget/i);
      await store.update("run", run.id, { prepaidBudgetCents: undefined });
      await store.update("run", run.id, {
        billing: {
          ...run.billing!,
          mode: "prepaid",
          budgetIncludesMarkup: false,
        },
      });
      await assert.rejects(continueRun(store, run.id, body), /fixed budget/i);
      await store.update("run", run.id, { billing: run.billing });
      await unchanged();
      const savedEvidence = await store.insert("evidence", {
        runId: run.id,
        phase: "explore",
        kind: "http",
        contextId: "saved-identity",
        action: { method: "GET", url: project.origin },
        observation: { status: 500, body: "Controlled failure" },
      });
      const savedFinding = await store.insert("finding", {
        runId: run.id,
        projectId: project.id,
        title: "Saved finding",
        surface: "/",
        method: "GET",
        severity: "medium",
        expected: "HTTP 200",
        actual: "HTTP 500",
        basis: "Controlled test",
        steps: "Read the page",
        evidenceIds: [savedEvidence.id],
        assertion: { field: "status", operator: "equals", value: 200 },
        status: "confirmed",
        fingerprint: "saved-cost-finding",
      });
      await store.query(
        "UPDATE lux_limits SET monthly_cents=$2 WHERE owner=$1",
        [store.owner, initialUsage.usedCents + continuationHold - 1],
      );
      await assert.rejects(
        continueRun(store, run.id, body),
        /monthly spending limit/,
      );
      await unchanged();
      await store.query(
        "UPDATE lux_limits SET monthly_cents=300 WHERE owner=$1",
        [store.owner],
      );
      process.env.LUX_MONTHLY_CENTS = String(
        initialUsage.usedCents + continuationHold - 1,
      );
      await assert.rejects(
        continueRun(store, run.id, body),
        /platform has reached/,
      );
      delete process.env.LUX_MONTHLY_CENTS;
      await unchanged();
      const other = await enqueue(store, agent.id);
      await assert.rejects(continueRun(store, run.id, body), /overlaps/);
      await store.update("run", other.id, { state: "stopped" });
      await store.query("UPDATE lux_jobs SET state='retired' WHERE run_id=$1", [
        other.id,
      ]);
      const before = await usageLedger(store);
      const denied = new Request(
        `http://lux.test/api/v1/runs/${run.id}/continue`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        },
      );
      await assert.rejects(
        hostedAPI(denied, store.owner, {
          owner: store.owner,
          scopes: ["write"],
        } as never),
        /does not permit/,
      );
      await assert.rejects(
        continueRun(new PostgresStore("clerk:other"), run.id, body),
        /not found/,
      );
      const request = () =>
        new Request(`http://lux.test/api/v1/runs/${run.id}/continue`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
      const access = { owner: store.owner, scopes: ["run"] } as never;
      if (process.env.LUX_CONTINUATION_BROWSER === "1") {
        const { chromium } = await import("playwright");
        const directory = await mkdtemp(
          join(tmpdir(), "lux-cost-continuation-"),
        );
        const app = await createLux({ directory, worker: false, port: 0 });
        const browser = await chromium.launch();
        const lint = process.env.LUX_LINTAPPLE_PLAYWRIGHT
          ? await import(process.env.LUX_LINTAPPLE_PLAYWRIGHT)
          : null;
        const reports: object[] = [];
        await mkdir("test-results/continuation-cost", { recursive: true });
        try {
          const page = await browser.newPage();
          page.setDefaultTimeout(10000);
          await page.route(`**/api/runs/${run.id}{,/**}`, async (route) => {
            const incoming = route.request();
            if (
              incoming.method() === "POST" &&
              incoming.url().endsWith("/continue")
            )
              body.requestId = incoming.postDataJSON().requestId;
            let response: Response;
            try {
              response = await hostedAPI(
                new Request(incoming.url(), {
                  method: incoming.method(),
                  headers: incoming.headers(),
                  ...(incoming.postData() ? { body: incoming.postData() } : {}),
                }),
                store.owner,
                {
                  id: "browser-test",
                  owner: store.owner,
                  scopes: ["read", "run"],
                },
              );
            } catch (error) {
              response = failure(error);
            }
            await route.fulfill({
              status: response.status,
              headers: Object.fromEntries(response.headers),
              body: await response.text(),
            });
          });
          const audit = async (state: string) => {
            await page.evaluate(async () => {
              await Promise.all(
                document
                  .getAnimations()
                  .filter(
                    (animation) =>
                      animation.effect?.getComputedTiming().iterations !==
                      Infinity,
                  )
                  .map((animation) => animation.finished.catch(() => {})),
              );
            });
            const paragraphContrast = await page
              .locator(".dialog-frame p")
              .evaluateAll((paragraphs) =>
                paragraphs.map((paragraph) => {
                  const rgb = (value: string) => {
                    const canvas = document.createElement("canvas");
                    canvas.width = canvas.height = 1;
                    const context = canvas.getContext("2d")!;
                    context.fillStyle = value;
                    context.fillRect(0, 0, 1, 1);
                    return [...context.getImageData(0, 0, 1, 1).data].map(
                      (channel, index) =>
                        index === 3 ? channel / 255 : channel,
                    );
                  };
                  const luminance = (channels: number[]) =>
                    channels
                      .slice(0, 3)
                      .map((channel) => {
                        const value = channel / 255;
                        return value <= 0.04045
                          ? value / 12.92
                          : ((value + 0.055) / 1.055) ** 2.4;
                      })
                      .reduce(
                        (sum, value, index) =>
                          sum + value * [0.2126, 0.7152, 0.0722][index]!,
                        0,
                      );
                  const dialog = paragraph.closest('[role="dialog"]')!;
                  const foreground = rgb(getComputedStyle(paragraph).color);
                  const background = rgb(
                    getComputedStyle(dialog).backgroundColor,
                  );
                  const lighter = Math.max(
                    luminance(foreground),
                    luminance(background),
                  );
                  const darker = Math.min(
                    luminance(foreground),
                    luminance(background),
                  );
                  return {
                    text: paragraph.textContent,
                    foreground,
                    background,
                    ratio: (lighter + 0.05) / (darker + 0.05),
                  };
                }),
              );
            for (const contrast of paragraphContrast) {
              assert(
                contrast.background.length === 3 ||
                  contrast.background[3] === 1,
                "The dialog background must be opaque.",
              );
              assert(
                contrast.foreground.length === 3 ||
                  contrast.foreground[3] === 1,
                "Dialog text must be opaque.",
              );
              assert(
                contrast.ratio >= 4.5,
                `Dialog text contrast is ${contrast.ratio}:1.`,
              );
            }
            await writeFile(
              `test-results/continuation-cost/contrast-${state}.json`,
              JSON.stringify(paragraphContrast, null, 2),
            );
            await page.screenshot({
              path: `test-results/continuation-cost/${state}.png`,
              fullPage: true,
            });
            if (lint) {
              try {
                await lint.expectUI(page, {
                  attach: async (
                    _name: string,
                    attachment: { body: string },
                  ) => {
                    reports.push(JSON.parse(attachment.body));
                    await writeFile(
                      `test-results/continuation-cost/lint-${state}.json`,
                      attachment.body,
                    );
                  },
                });
              } catch (error) {
                if (
                  !(error instanceof Error) ||
                  error.name !== "AssertionError"
                )
                  throw error;
              }
            }
          };
          for (const width of [390, 1440]) {
            await page.setViewportSize({
              width,
              height: width === 390 ? 844 : 900,
            });
            await store.query(
              "UPDATE lux_model_usage SET state='pending' WHERE run_id=$1",
              [run.id],
            );
            await page.goto(`${app.origin}/#run/${run.id}`);
            await page.reload();
            const open = page.getByRole("button", {
              name: "Continue with more allowance",
              exact: true,
            });
            await open.waitFor();
            assert(await open.isDisabled());
            await audit(`${width}-unknown-cost`);
            await store.query(
              "UPDATE lux_model_usage SET state='estimated' WHERE run_id=$1",
              [run.id],
            );
            await page.reload();
            await open.click();
            const costInput = page.getByLabel(
              "Total projected cost limit ($)",
              {
                exact: true,
              },
            );
            assert.equal(await costInput.inputValue(), "1.00");
            assert(
              await page
                .locator("#root")
                .evaluate((el) => el.hasAttribute("inert")),
              "Background controls must be inert while the dialog is open.",
            );
            await costInput.focus();
            for (let step = 0; step < 12; step++) {
              await page.keyboard.press("Tab");
              assert(
                await page
                  .getByRole("dialog", {
                    name: "Continue with more allowance",
                    exact: true,
                  })
                  .evaluate((el) => el.contains(document.activeElement)),
                await page.evaluate(
                  () =>
                    `Tab left the dialog: ${document.activeElement?.tagName}, focus=${document.hasFocus()}`,
                ),
              );
            }
            await page
              .getByLabel("Additional actions", { exact: true })
              .fill("20");
            await page
              .getByLabel("Additional minutes", { exact: true })
              .fill("5");
            await page
              .getByText(
                /Browser sign-in and temporary credentials must be established again/,
              )
              .waitFor();
            await audit(`${width}-dialog`);
            await page
              .getByRole("button", { name: "Continue run", exact: true })
              .click();
            await page
              .getByText(
                "Set a total cost limit above recorded cost before continuing.",
                { exact: true },
              )
              .waitFor();
            assert.equal((await store.get("run", run.id)).state, "stopped");
            await audit(`${width}-ceiling-error`);
            await costInput.fill("2.00");
            if (width === 390)
              await page
                .getByRole("button", { name: "Cancel", exact: true })
                .click();
            else {
              await page
                .getByRole("button", { name: "Continue run", exact: true })
                .click();
              await page
                .locator("#continue-run-dialog")
                .waitFor({ state: "hidden" });
              await page.getByText(/ of \$2\.00 limit$/).waitFor();
              await audit(`${width}-continued`);
              await page.setViewportSize({ width: 390, height: 844 });
              await audit("390-continued");
            }
          }
          await writeFile(
            "test-results/continuation-cost/browser.json",
            JSON.stringify(
              {
                passed: true,
                widths: [390, 1440],
                states: [
                  "unknown cost",
                  "dialog",
                  "ceiling error",
                  "continued",
                ],
                lintPassed: !reports.length,
                lintReports: reports,
              },
              null,
              2,
            ),
          );
        } finally {
          await browser.close();
          await app.close();
          await rm(directory, { recursive: true, force: true });
        }
      }
      const [a, b] = await Promise.all([
        hostedAPI(request(), store.owner, access),
        hostedAPI(request(), store.owner, access),
      ]);
      assert.equal(a.status, 201);
      assert.deepEqual(await a.json(), await b.json());
      assert(
        process.env.S3_BUCKET && process.env.AWS_REGION,
        "Configure the test evidence bucket and region.",
      );
      process.env.APP_ORIGIN = "https://lux.test";
      const replay = await callCustomerTool(
        "lux_post_runs_by_id_continue",
        { id: run.id, body, idempotencyKey: randomUUID() },
        access,
      );
      assert(!replay.isError, JSON.stringify(replay));
      const continued = await store.get("run", run.id);
      assert.equal(
        (await usageLedger(store)).reservedCents,
        before.reservedCents + continuationHold,
      );
      assert.equal(continued.id, run.id);
      assert.equal(continued.actions, 1000);
      assert.deepEqual(continued.snapshot, run.snapshot);
      assert.equal(runCostLimit(continued), 200);
      assert.equal(runLimits(continued).maxCostCents, 200);
      assert.deepEqual(
        await store.get("finding", savedFinding.id),
        savedFinding,
      );
      assert.deepEqual(
        await store.get("evidence", savedEvidence.id),
        savedEvidence,
      );
      const continuedCost = await runCost(store, continued);
      assert.equal(continuedCost.budgetMicros, 2000000);
      assert.equal(
        continuedCost.model.estimatedMicros,
        priorCost.model.estimatedMicros,
      );
      assert.equal(
        continuedCost.totalEstimatedMicros,
        priorCost.totalEstimatedMicros,
      );
      assert.deepEqual(await store.get("coverage", coverage.id), coverage);
      assert.equal(continued.sessionId, undefined);
      assert.equal(continued.continuation?.number, 1);
      assert.equal(
        (
          await store.query(
            "SELECT state FROM lux_rpc WHERE run_id=$1 AND request_id=$2",
            [run.id, pendingRequest],
          )
        ).rows[0].state,
        "started",
        "Keep the lost control response for audit; never replay it.",
      );
      assert.equal(runLimits(continued).actionLimit, 1020);
      assert.equal(runLimits(continued).toolCallLimit, 4080);
      const input = JSON.parse(await new Runner(store).sessionInput(continued));
      assert.equal(input.coverage[0].id, coverage.id);
      assert.equal(input.allowance.maxCostCents, 200);
      assert.match(input.instruction, /fresh identity/);
      assert.equal(continued.execution, "openai_hosted");
      assert.equal(
        (
          await store.query("SELECT state FROM lux_jobs WHERE run_id=$1", [
            run.id,
          ])
        ).rows[0].state,
        "retired",
      );
      await historicalWorker(store, continued, true);
      const job = (
        await store.query("SELECT * FROM lux_jobs WHERE run_id=$1", [run.id])
      ).rows[0];
      assert.equal(job.state, "queued");
      assert.equal(job.machine_id, null);
      assert.notEqual(job.attempt_id, oldJob.attempt_id);
      assert.notEqual(job.token_hash, oldJob.token_hash);
      await assert.rejects(
        continueRun(store, run.id, { ...body, additionalActions: 21 }),
        /different inputs/,
      );
      await assert.rejects(
        continueRun(store, run.id, { ...body, requestId: randomUUID() }),
        /Only a stopped/,
      );
      await store.query("UPDATE lux_jobs SET state='active' WHERE run_id=$1", [
        run.id,
      ]);
      const rpc = (
        token: string,
        operation: string,
        args: unknown[],
        method = "get",
      ) =>
        workerAPI(
          new Request(`http://lux.test/api/worker/${operation}`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${token}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              runId: run.id,
              requestId: randomUUID(),
              method,
              args,
            }),
          }),
          operation,
        );
      await assert.rejects(
        rpc(oldToken, "bootstrap", [
          WORKER_PROTOCOL,
          "verify-fix-v1",
          "continue-run-v1",
        ]),
        /authorization/,
      );
      const token = unseal(job.token_box, run.id);
      await assert.rejects(
        rpc(token, "bootstrap", [WORKER_PROTOCOL, "verify-fix-v1"]),
        /does not support run continuation/,
      );
      assert.equal(
        (
          await rpc(token, "bootstrap", [
            WORKER_PROTOCOL,
            "verify-fix-v1",
            "continue-run-v1",
          ])
        ).status,
        200,
      );
      await store.update("run", run.id, { state: "running" });
      await enforceCostBudget(store, await store.get("run", run.id));
      assert.equal(
        (await store.get("run", run.id)).state,
        "running",
        "The new ceiling, rather than the exhausted original ceiling, governs input",
      );
      await Promise.all(
        Array.from({ length: 20 }, () => store.reserveAction(run.id, false)),
      );
      assert.equal((await store.get("run", run.id)).actions, 1020);
      await assert.rejects(store.reserveAction(run.id, false), /limit/);
      await assert.rejects(
        rpc(token, "store", [run.id, false], "reserveAction"),
        /limit/,
      );
      assert.equal(
        (
          await store.query(
            "SELECT count(*)::int AS count FROM lux_rpc WHERE run_id=$1 AND state='rejected'",
            [run.id],
          )
        ).rows[0].count,
        1,
        "A denied action has a known result and must not prevent continuation",
      );
      const stoppedAttempt = randomUUID();
      await store.update("run", run.id, {
        state: "stopping",
        sessionAttempt: stoppedAttempt,
        sessionCreating: true,
      });
      await assert.rejects(
        rpc(token, "provider", [run.id, stoppedAttempt], "create"),
        /Run is not active/,
      );
      assert.equal((await store.get("run", run.id)).sessionCreating, false);
      assert.equal((await store.get("run", run.id)).state, "stopping");
      assert.equal(
        (
          await store.query(
            "SELECT 1 FROM lux_session_attempts WHERE run_id=$1 AND attempt_id=$2",
            [run.id, stoppedAttempt],
          )
        ).rowCount,
        0,
      );
      assert.equal(
        (
          await store.query(
            "SELECT 1 FROM lux_rpc WHERE run_id=$1 AND state='started'",
            [run.id],
          )
        ).rowCount,
        1,
        "The old transport receipt remains; all new rejected operations have known results.",
      );
      await store.update("run", run.id, {
        state: "blocked",
        error: "A known activity link failed",
      });
      await retireCurrentAttempt();
      await assert.rejects(
        continueRun(store, run.id, { ...body, requestId: randomUUID() }),
        /already continued/,
      );
      const candidate = await store.insert("finding", {
        runId: run.id,
        projectId: project.id,
        title: "Pending verification",
        surface: "/",
        method: "GET",
        severity: "medium",
        expected: "Successful response",
        actual: "Failed response",
        basis: "The assigned page must load",
        steps: "Open the assigned page",
        evidenceIds: [],
        assertion: { field: "status", operator: "equals", value: 200 },
        status: "candidate",
        fingerprint: "continuation-candidate",
      });
      await store.update("run", run.id, { candidateId: candidate.id });
      const next = {
        ...body,
        requestId: randomUUID(),
        expectedContinuation: 1,
      };
      const result = await Promise.allSettled([
        continueRun(store, run.id, next),
        continueRun(store, run.id, { ...next, requestId: randomUUID() }),
      ]);
      assert.equal(result.filter((r) => r.status === "fulfilled").length, 1);
      const verifying = await store.get("run", run.id);
      assert.equal(verifying.error, undefined);
      assert.equal(
        verifying.snapshot.agent.maxCostCents,
        run.snapshot.agent.maxCostCents,
      );
      assert.equal(verifying.phase, "verify");
      assert.equal(verifying.candidateId, candidate.id);
      const verificationInput = JSON.parse(
        await new Runner(store).sessionInput(verifying),
      );
      assert.equal(verificationInput.candidate.id, candidate.id);
      assert.equal(verificationInput.allowance.actionLimit, 1040);
      assert.match(verificationInput.instruction, /fresh identity/);
      await historicalWorker(store, verifying, true);
      // An authenticated heartbeat waiting for the account lock must not cross attempts.
      let delayedHeartbeat!: Promise<void>;
      await store.update("run", run.id, { state: "stopped" });
      await store.query("UPDATE lux_jobs SET state='active' WHERE run_id=$1", [
        run.id,
      ]);
      await store.transaction(async () => {
        const currentJob = (
          await store.query("SELECT * FROM lux_jobs WHERE run_id=$1", [run.id])
        ).rows[0];
        delayedHeartbeat = assert.rejects(
          rpc(unseal(currentJob.token_box, run.id), "heartbeat", []),
          /authorization/,
        );
        const deadline = Date.now() + 3000;
        while (
          (
            await store.query(
              "SELECT rpc_count FROM lux_jobs WHERE run_id=$1",
              [run.id],
            )
          ).rows[0].rpc_count === currentJob.rpc_count
        ) {
          assert(
            Date.now() < deadline,
            "Heartbeat did not reach authorization",
          );
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        await retireCurrentAttempt();
        await continueRun(store, run.id, {
          ...body,
          requestId: randomUUID(),
          expectedContinuation: 2,
        });
      });
      await delayedHeartbeat;
      assert.equal((await store.get("run", run.id)).continuation?.number, 3);
      await mkdir("test-results/continuation-cost", { recursive: true });
      await writeFile(
        "test-results/continuation-cost/acceptance.json",
        JSON.stringify(
          {
            passed: true,
            request: body,
            priorCost,
            continuedCost,
            continued,
            mcp: replay,
            savedEvidence,
            savedFinding,
            reservationBefore: before,
            reservationAfter: await usageLedger(store),
            freshIdentityInstruction: input.instruction,
          },
          null,
          2,
        ),
      );
    } finally {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  },
);

async function enqueue(...args: Parameters<typeof nativeEnqueue>) {
  return historicalWorker(args[0], await nativeEnqueue(...args));
}
