// Real PostgreSQL and HTTP handlers; only the paid provider is synthetic.
// Failures: budget exhaustion deletes progress; stale/concurrent edits authorize
// extra spend; a lost provider response creates a session or resumes twice;
// write-only tokens authorize spending; expiry or Stop loses to a pending resume.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { Runner } from "../src/runner.ts";
import { AnthropicAgentsAPI } from "../src/anthropic-provider.ts";
import { reconcileVanillaRun } from "../src/vanilla.ts";
import { hostedAPI, failure } from "../src/hosted-api.ts";
import { runCost } from "../src/costs.ts";
import { runCostLimit } from "../src/run-limits.ts";
import { createLux } from "./local-server.ts";
import { checkPage } from "./ui-audit.ts";

test(
  "budget recovery preserves the session through HTTP, provider reconciliation and browser controls",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const url = process.env.LUX_TEST_DATABASE_URL!;
    assert.match(new URL(url).pathname, /^\/lux_test_/);
    const admin = new Pool({ connectionString: url });
    const schema = `budget_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE SCHEMA ${schema}`);
    const isolated = new URL(url);
    isolated.searchParams.set("options", `-c search_path=${schema}`);
    process.env.DATABASE_URL = isolated.toString();
    delete process.env.LUX_HOSTED_ANTHROPIC_API_KEY;
    const pool = database();
    const store = new PostgresStore(`clerk:budget_${randomUUID()}`);
    const calls: string[] = [];
    let providerStatus = "idle",
      providerBudget = "20",
      loseResponse = false;
    const realFetch = globalThis.fetch;
    t.mock.method(
      globalThis,
      "fetch",
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init),
          address = new URL(request.url);
        if (address.hostname !== "api.anthropic.com")
          return realFetch(input, init);
        const path = address.pathname;
        calls.push(`${request.method} ${path}`);
        if (path.endsWith("/events") && request.method === "POST") {
          const body = await request.json();
          providerStatus = body.events.some(
            (event: { type: string }) => event.type === "user.interrupt",
          )
            ? "idle"
            : "running";
          return Response.json({ data: [], has_more: false });
        }
        if (path.endsWith("/events"))
          return Response.json({
            data: [
              {
                id: "evt_user",
                type: "user.message",
                content: [{ type: "text", text: "Test the documentation" }],
                processed_at: new Date().toISOString(),
              },
              {
                id: "evt_budget",
                type: "session.status_idle",
                stop_reason: { type: "budget_reached" },
                processed_at: new Date().toISOString(),
              },
            ],
            has_more: false,
          });
        assert.equal(path, "/v1/sessions/sesn_budget");
        if (request.method === "POST") {
          providerBudget = (await request.json()).budget.max_list_cost.amount;
          providerStatus = "running";
          if (loseResponse) {
            loseResponse = false;
            return Response.json(
              {
                type: "error",
                error: {
                  type: "api_error",
                  message: "Synthetic response lost after applying budget",
                },
              },
              { status: 500 },
            );
          }
        }
        return Response.json({
          id: "sesn_budget",
          agent: {
            id: "agent_budget",
            model: { id: "claude-sonnet-5-5" },
            system: null,
          },
          environment_id: "env_budget",
          status: providerStatus,
          created_at: new Date().toISOString(),
          metadata: {},
          usage: {
            input_tokens: 100000,
            output_tokens: 4000,
            active_seconds: 1,
          },
          budget: {
            type: "limit",
            max_list_cost: { amount: providerBudget, currency: "USD" },
          },
        });
      },
    );
    const api = new AnthropicAgentsAPI("synthetic-budget-key");
    const access = {
      id: "budget-e2e",
      owner: store.owner,
      scopes: ["read", "run"],
    };
    const server = createServer(async (req, res) => {
      try {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const response = await hostedAPI(
          new Request(`http://127.0.0.1${req.url}`, {
            method: req.method,
            headers: { "content-type": "application/json" },
            ...(chunks.length ? { body: Buffer.concat(chunks) } : {}),
          }),
          store.owner,
          req.headers["x-test-scope"]
            ? { ...access, scopes: [String(req.headers["x-test-scope"])] }
            : access,
          store,
        ).catch(failure);
        res.writeHead(response.status, Object.fromEntries(response.headers));
        res.end(await response.text());
      } catch (error) {
        res.writeHead(500).end(String(error));
      }
    });
    let app: Awaited<ReturnType<typeof createLux>> | undefined;
    const output = "test-results/run-budget";
    await mkdir(output, { recursive: true });
    try {
      await migrate(pool);
      const project = await store.insert(
        "project",
        projectSchema.parse({
          name: "Stripe documentation",
          origin: "https://docs.stripe.com",
        }),
      );
      const agent = await store.insert(
        "agent",
        agentSchema.parse({
          name: "docs.stripe.com",
          projectId: project.id,
          mode: "vanilla",
          model: "claude-sonnet-5-5",
          maxCostCents: 25,
          maxMinutes: 15,
        }),
      );
      let run = await new Runner(store).startRun(agent.id);
      run = await store.update("run", run.id, {
        state: "running",
        execution: "openai_hosted",
        sessionId: "sesn_budget",
        explorerSessionId: "sesn_budget",
        sessionAttempt: randomUUID(),
        nativeBrowserReadyAt: new Date().toISOString(),
        actions: 8,
      });
      await store.query(
        "INSERT INTO lux_sessions(session_id,run_id,owner,attempt_id,phase) VALUES($1,$2,$3,$4,'explore')",
        [run.sessionId, run.id, store.owner, run.sessionAttempt],
      );
      await reconcileVanillaRun(store, run.id, api);
      const paused = await store.get("run", run.id);
      assert.equal(paused.state, "paused");
      assert(paused.budgetPause);
      assert.equal(paused.error, undefined);
      assert.equal(paused.sessionId, "sesn_budget");
      assert.equal(paused.actions, 8);
      const originalCost = (await runCost(store, paused)).totalEstimatedMicros;
      assert(originalCost > 0);
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      const request = async (
        suffix: string,
        body?: unknown,
        scope?: string,
      ) => {
        const response = await fetch(
          `${origin}/api/v1/runs/${run.id}${suffix}`,
          {
            method: body ? "POST" : "GET",
            headers: {
              "content-type": "application/json",
              ...(scope ? { "x-test-scope": scope } : {}),
            },
            ...(body ? { body: JSON.stringify(body) } : {}),
          },
        );
        return { status: response.status, body: await response.json() };
      };
      const save = {
        requestId: randomUUID(),
        expectedMaxCostCents: 25,
        maxCostCents: 200,
        resume: false,
      };
      assert.equal((await request("/budget", save, "write")).status, 403);
      assert.equal((await request("/budget", save)).status, 200);
      assert.equal((await request("/budget", save)).status, 200);
      assert.equal(
        (await request("/budget", { ...save, maxCostCents: 300 })).status,
        409,
      );
      assert.equal(
        (
          await request("/budget", {
            ...save,
            requestId: randomUUID(),
            maxCostCents: 300,
          })
        ).status,
        409,
      );
      assert.equal(
        (
          await request("/budget", {
            ...save,
            requestId: randomUUID(),
            expectedMaxCostCents: 200,
            maxCostCents: -1,
          })
        ).status,
        400,
      );
      assert.equal(calls.filter((c) => c.startsWith("POST")).length, 0);
      assert.equal((await store.get("agent", agent.id)).maxCostCents, 25);
      assert.equal(
        (await request("/control", { command: "resume" })).status,
        200,
      );
      loseResponse = true;
      await assert.rejects(() => reconcileVanillaRun(store, run.id, api));
      assert((await store.get("run", run.id)).budgetResume);
      await reconcileVanillaRun(store, run.id, api);
      const continued = await store.get("run", run.id);
      assert.equal(continued.state, "running");
      assert.equal(continued.budgetResume, undefined);
      assert.equal(continued.sessionId, paused.sessionId);
      assert.equal(continued.actions, 8);
      assert.equal(runCostLimit(continued), 200);
      assert.equal(calls.filter((c) => c.startsWith("POST")).length, 1);
      assert.equal(
        (await runCost(store, continued)).totalEstimatedMicros,
        originalCost,
      );
      const costResponse = await request("/cost");
      assert.equal(costResponse.body.budgetMicros, 2000000);

      const uiReports: unknown[] = [];
      if (process.env.LUX_BUDGET_BROWSER === "1") {
        const { chromium } = await import("playwright");
        app = await createLux({
          directory: `${output}/sqlite`,
          worker: false,
          port: 0,
        });
        const browser = await chromium.launch();
        const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
        try {
          for (const width of [1280, 390])
            for (const theme of ["dark", "light"] as const) {
              providerStatus = "idle";
              providerBudget = "20";
              await store.update("run", run.id, {
                state: "running",
                budgetCents: undefined,
                budgetPause: undefined,
                budgetResume: undefined,
              });
              await reconcileVanillaRun(store, run.id, api);
              const page = await browser.newPage({
                viewport: { width, height: width === 390 ? 844 : 860 },
                colorScheme: theme,
                hasTouch: width === 390,
              });
              await page.route(`**/api/runs/${run.id}{,/**}`, async (route) => {
                const incoming = route.request();
                const response = await hostedAPI(
                  new Request(incoming.url(), {
                    method: incoming.method(),
                    headers: incoming.headers(),
                    ...(incoming.postData()
                      ? { body: incoming.postData()! }
                      : {}),
                  }),
                  store.owner,
                  access,
                  store,
                ).catch(failure);
                await route.fulfill({
                  status: response.status,
                  headers: Object.fromEntries(response.headers),
                  body: await response.text(),
                });
                if (
                  incoming.method() === "POST" &&
                  (incoming.url().endsWith("/budget") ||
                    incoming.url().endsWith("/control"))
                )
                  await reconcileVanillaRun(store, run.id, api);
              });
              await page.goto(`${app.origin}/#run/${run.id}`);
              const audit = async (state: string) => {
                const report = await checkPage(page, policy);
                uiReports.push({ width, theme, state, ...report });
                await page.screenshot({
                  path: `${output}/${width}-${theme}-${state}.png`,
                  fullPage: true,
                });
                assert.deepEqual(
                  report.findings,
                  [],
                  `UI findings for ${width} ${theme} ${state}`,
                );
              };
              await page
                .getByRole("button", {
                  name: "Increase budget and continue",
                  exact: true,
                })
                .waitFor();
              await audit("paused");
              const increase = page.getByRole("button", {
                name: "Increase budget and continue",
                exact: true,
              });
              if (width === 390) await increase.tap();
              else await increase.click();
              await page.getByLabel("New total budget ($)").fill("0.10");
              assert(
                await page
                  .getByRole("button", {
                    name: "Set budget and continue",
                    exact: true,
                  })
                  .isDisabled(),
              );
              await page.getByLabel("New total budget ($)").fill("2.00");
              await audit("increase");
              const confirm = page.getByRole("button", {
                name: "Set budget and continue",
                exact: true,
              });
              await page.route(
                "**/api/runs/*/budget",
                (route) =>
                  route.fulfill({
                    status: 503,
                    json: { error: "Temporarily unavailable." },
                  }),
                { times: 1 },
              );
              await confirm.focus();
              await page.keyboard.press("Enter");
              await page.getByRole("dialog").getByRole("alert").waitFor();
              assert(
                await confirm.evaluate(
                  (button) => button === document.activeElement,
                ),
              );
              if (width === 390) await confirm.tap();
              else await confirm.click();
              await page
                .getByRole("button", { name: "Pause", exact: true })
                .waitFor({ timeout: 20000 });
              await page
                .getByRole("region", { name: "Run budget", exact: true })
                .getByText("$2.00", { exact: true })
                .waitFor();
              await page
                .getByRole("region", { name: "Run budget", exact: true })
                .getByText("$0.24", { exact: true })
                .waitFor();
              await audit("continued");
              const geometry = await page
                .getByRole("button", { name: "Pause", exact: true })
                .evaluate((el) => {
                  const b = el.getBoundingClientRect(),
                    i = el.querySelector("img")!.getBoundingClientRect();
                  return {
                    width: b.width,
                    height: b.height,
                    dx: i.x + i.width / 2 - b.x - b.width / 2,
                    dy: i.y + i.height / 2 - b.y - b.height / 2,
                  };
                });
              assert.equal(geometry.width, width === 390 ? 44 : 32);
              assert.equal(geometry.height, width === 390 ? 44 : 32);
              assert(
                Math.abs(geometry.dx) < 0.5 && Math.abs(geometry.dy) < 0.5,
              );
              const active = await store.get("run", run.id);
              assert.equal(active.sessionId, paused.sessionId);
              assert.equal(active.state, "running");
              const pause = page.getByRole("button", {
                name: "Pause",
                exact: true,
              });
              const pauseResponse = page.waitForResponse(
                (response) =>
                  response.url().endsWith("/control") &&
                  response.request().method() === "POST",
              );
              if (width === 390) await pause.tap();
              else await pause.click();
              await pauseResponse;
              await reconcileVanillaRun(store, run.id, api);
              await reconcileVanillaRun(store, run.id, api);
              await page
                .getByRole("heading", { name: "Testing paused", exact: true })
                .waitFor();
              await page.close();
            }
        } finally {
          await browser.close();
        }
      }
      providerStatus = "idle";
      await store.update("run", run.id, { state: "running" });
      // The first stop spends the held-back money on a report. Without one, the
      // next stop pauses the run.
      await reconcileVanillaRun(store, run.id, api);
      assert.equal((await store.get("run", run.id)).state, "running");
      providerStatus = "idle";
      await reconcileVanillaRun(store, run.id, api);
      const atBudget = await store.get("run", run.id);
      const stopRequest = {
        requestId: randomUUID(),
        expectedMaxCostCents: runCostLimit(atBudget),
        maxCostCents: 300,
      };
      assert.equal((await request("/budget", stopRequest)).status, 200);
      assert.equal(
        (await request("/control", { command: "stop" })).status,
        200,
      );
      const stopped = await store.get("run", run.id);
      assert.equal(stopped.state, "stopping");
      assert.equal(stopped.budgetResume, undefined);
      const expiring = await store.insert("run", {
        ...paused,
        state: "paused",
        budgetPause: {
          at: new Date().toISOString(),
          maxCostCents: 25,
          expiresAt: new Date(Date.now() - 1000).toISOString(),
        },
      });
      const expiredResponse = await fetch(
        `${origin}/api/v1/runs/${expiring.id}/budget`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            requestId: randomUUID(),
            expectedMaxCostCents: 25,
            maxCostCents: 200,
          }),
        },
      );
      assert.equal(expiredResponse.status, 409);
      await store.query(
        "UPDATE lux_records SET data=jsonb_set(data,'{createdAt}',to_jsonb($2::text)) WHERE owner=$3 AND kind='run' AND id=$1",
        [
          expiring.id,
          new Date(Date.now() - 26 * 60000).toISOString(),
          store.owner,
        ],
      );
      // Expiry starts cleanup in the same tick. This copy shares another run's
      // session, so cleanup must refuse to record usage for or delete it.
      await assert.rejects(
        reconcileVanillaRun(store, expiring.id, api),
        /Provider usage ownership conflict/,
      );
      const expired = await store.get("run", expiring.id);
      assert.equal(expired.state, "stopping");
      assert.equal(expired.stopReason, "Time limit reached");
      assert(
        !calls.some((c) => c === "POST /v1/sessions" || c.startsWith("DELETE")),
      );
      await writeFile(
        `${output}/report.json`,
        JSON.stringify(
          {
            runId: run.id,
            sessionId: paused.sessionId,
            originalCost,
            providerWrites: calls.filter((c) => c.startsWith("POST")).length,
            uiReports,
            expiry: "stopping",
            stopCanceledPendingResume: true,
          },
          null,
          2,
        ),
      );
    } finally {
      if (server.listening)
        await new Promise<void>((resolve) => server.close(() => resolve()));
      await app?.close();
      await rm(`${output}/sqlite`, { recursive: true, force: true });
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  },
);
