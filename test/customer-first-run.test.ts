// Real customer API, encrypted access, PostgreSQL, evidence storage, and target
// browser actions. Only the provider session transport is synthetic.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { chromium } from "playwright";
import { createCustomerTarget } from "./customer-target.ts";
import { migrate } from "../scripts/migrate.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { hostedAPI, csrf } from "../src/hosted-api.ts";
import { dispatchVanilla } from "../src/vanilla.ts";
import { MODEL } from "../src/domain.ts";

test(
  "an empty customer recovers setup and inspects a real authenticated defect",
  { skip: !process.env.LUX_TEST_DATABASE_URL, timeout: 60000 },
  async (t) => {
    const target = await createCustomerTarget();
    const url = new URL(process.env.LUX_TEST_DATABASE_URL!);
    assert.match(url.pathname, /^\/lux_test_/);
    const admin = new Pool({ connectionString: url.toString() });
    const schema = `customer_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE SCHEMA ${schema}`);
    url.searchParams.set("options", `-c search_path=${schema}`);
    Object.assign(process.env, {
      DATABASE_URL: url.toString(),
      APP_ORIGIN: "https://lux.test",
      LUX_RUNTIME: "local",
      LUX_TEST_TRANSPORT: "1",
      LUX_HOSTED_ANTHROPIC_API_KEY: "",
      LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
      LUX_CSRF_SECRET: "first-run-test",
      NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "test",
      CLERK_SECRET_KEY: "test",
      CLERK_WEBHOOK_SIGNING_SECRET: "test",
      CRON_SECRET: "test",
    });
    const pool = database(),
      store = new PostgresStore(`clerk:customer_${randomUUID()}`);
    const browser = await chromium.launch({ headless: true });
    const originalFetch = globalThis.fetch;
    let status = "running",
      sessionDeleted = false;
    let report: Record<string, unknown> | undefined;
    const usage = { input_tokens: 100, output_tokens: 50, total_tokens: 150 };
    t.mock.method(
      globalThis,
      "fetch",
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const request = new Request(input, init),
          url = new URL(request.url);
        if (url.hostname !== "api.openai.com")
          return originalFetch(input, init);
        if (/^\/v1\/models(?:\/|$)/.test(url.pathname))
          return request.headers.get("authorization") ===
            "Bearer sk-test-first-customer"
            ? Response.json({ id: MODEL })
            : Response.json(
                {
                  error: {
                    message: "Rejected",
                    type: "authentication_error",
                    code: "invalid_api_key",
                  },
                },
                { status: 401 },
              );
        if (
          request.method === "POST" &&
          url.pathname === "/v1/agents/sessions"
        ) {
          const body = await request.json();
          assert.equal(
            body.environment.env.LUX_TEST_USERNAME,
            target.login.username,
          );
          assert.equal(
            body.environment.env.LUX_TEST_PASSWORD,
            target.login.password,
          );
          const page = await browser.newPage();
          try {
            await page.goto(target.origin);
            await page
              .getByLabel("Email", { exact: true })
              .fill(body.environment.env.LUX_TEST_USERNAME);
            await page
              .getByLabel("Password", { exact: true })
              .fill("incorrect");
            await page
              .getByRole("button", { name: "Sign in", exact: true })
              .click();
            await page
              .getByRole("status")
              .filter({ hasText: "Invalid credentials" })
              .waitFor();
            assert.equal(
              await page.getByLabel("Email", { exact: true }).inputValue(),
              target.login.username,
            );
            await page
              .getByLabel("Password", { exact: true })
              .fill(body.environment.env.LUX_TEST_PASSWORD);
            await page
              .getByRole("button", { name: "Sign in", exact: true })
              .click();
            await page.getByLabel("Street", { exact: true }).waitFor();
            for (let attempt = 0; attempt < 2; attempt++) {
              await page
                .getByLabel("Street", { exact: true })
                .fill(`10 Main Street ${attempt}`);
              await page.getByLabel("Apartment", { exact: true }).fill("4B");
              const saved = page.waitForResponse(
                (response) =>
                  response.url() === target.origin + "/api/addresses" &&
                  response.request().method() === "POST",
              );
              await page
                .getByRole("button", { name: "Save address", exact: true })
                .click();
              assert.equal((await saved).status(), 201);
              await page.reload();
              await page
                .getByText(`10 Main Street ${attempt} — Apartment: None`, {
                  exact: true,
                })
                .waitFor();
              await page
                .getByRole("button", { name: "Delete address", exact: true })
                .click();
              await page
                .locator("#addresses article")
                .waitFor({ state: "hidden" });
            }
            const evidence =
              "Two authenticated save/reload attempts preserved street and lost apartment 4B. Both disposable addresses were deleted.";
            const observation = await store.insert("evidence", {
              runId: body.metadata.lux_run,
              phase: "explore",
              kind: "browser",
              contextId: "first-customer-session",
              action: { action: "inspect" },
              observation: { url: target.origin, body: evidence },
            });
            report = {
              findings: [
                {
                  title: "Apartment disappears after saving an address",
                  severity: "high",
                  surface: null,
                  primaryEvidenceId: observation.id,
                  impact: "A delivery address loses its apartment number.",
                  expected: "Apartment 4B persists after reload.",
                  actual: "The saved address displays Apartment: None.",
                  steps:
                    "Sign in, save a street and apartment 4B, then reload. Repeat with a fresh address.",
                  suggestedFix:
                    "Persist the apartment field when creating an address.",
                  evidence,
                },
              ],
              blockers: [],
            };
            await mkdir("test-results/readiness-f07-first-run", {
              recursive: true,
            });
            await page.screenshot({
              path: "test-results/readiness-f07-first-run/cleanup.png",
            });
          } finally {
            await page.close();
          }
        }
        if (
          url.pathname.endsWith("/traces") ||
          url.pathname.endsWith("/artifacts")
        )
          return Response.json({ data: [], has_more: false });
        if (url.pathname.endsWith("/turns"))
          return Response.json({
            data: [
              {
                id: "turn",
                status: "completed",
                created_at: 100,
                started_at: 101,
                completed_at: 102,
                usage,
              },
            ],
            has_more: false,
          });
        if (url.pathname.endsWith("/items"))
          return Response.json({
            data: [
              {
                id: "answer",
                type: "message",
                role: "assistant",
                phase: "final_answer",
                turn_id: "turn",
                content: [
                  { type: "output_text", text: JSON.stringify(report) },
                ],
              },
            ],
            has_more: false,
          });
        if (request.method === "DELETE") sessionDeleted = true;
        return Response.json({ id: "first-customer-session", status, usage });
      },
    );
    const request = (path: string, method: string, body?: unknown) =>
      hostedAPI(
        new Request(`https://lux.test/api${path}`, {
          method,
          headers: {
            origin: "https://lux.test",
            "content-type": "application/json",
            "x-lux-csrf": csrf(store.owner),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
        store.owner,
        undefined,
        store,
      );
    try {
      await migrate(pool);
      assert.equal(
        (await (await request("/state", "GET")).json()).projects.length,
        0,
      );
      const setup = await (
        await request("/setup", "POST", {
          project: { origin: target.origin, allowLocal: true },
        })
      ).json();
      await assert.rejects(
        request("/account/openai-key", "PUT", {
          apiKey: "sk-test-invalid-customer",
        }),
        /rejected/,
      );
      assert.equal(
        (await store.get("project", setup.project.id)).origin,
        target.origin,
      );
      await request("/account/openai-key", "PUT", {
        apiKey: "sk-test-first-customer",
      });
      await request(
        `/projects/${setup.project.id}/login-credentials`,
        "PUT",
        target.login,
      );
      const state = await (await request("/state", "GET")).text();
      assert(!state.includes(target.login.password));
      assert(!state.includes("sk-test-first-customer"));
      const preflight = await request(
        `/agents/${setup.agent.id}/preflight`,
        "POST",
        {},
      );
      assert.equal(preflight.status, 200);
      const admitted = await request(
        `/agents/${setup.agent.id}/runs`,
        "POST",
        {},
      );
      assert.equal(admitted.status, 201);
      const run = await admitted.json();
      await dispatchVanilla(5, true);
      assert.equal((await store.get("run", run.id)).state, "running");
      status = "idle";
      await dispatchVanilla(5, false);
      await dispatchVanilla(5, false);
      assert.equal((await store.get("run", run.id)).state, "completed");
      const feed = await (
        await request("/findings/search", "POST", { actionableOnly: true })
      ).json();
      assert.equal(feed.total, 1);
      const detail = await (await request(`/runs/${run.id}`, "GET")).json();
      assert(detail.evidence.length > 0);
      const evidence = await (
        await request(`/evidence/${feed.items[0].evidenceIds[0]}`, "GET")
      ).json();
      assert.match(evidence.observation.body, /Two authenticated save\/reload/);
      assert(sessionDeleted);
      assert.equal(
        (
          await store.query(
            "SELECT 1 FROM lux_sessions WHERE owner=$1 AND NOT closed",
            [store.owner],
          )
        ).rowCount,
        0,
      );
      await request(
        `/projects/${setup.project.id}/login-credentials`,
        "DELETE",
      );
      await request("/account/openai-key", "DELETE");
      assert.equal(
        (
          await store.query("SELECT 1 FROM lux_secrets WHERE owner=$1", [
            store.owner,
          ])
        ).rowCount,
        0,
      );
      await writeFile(
        "test-results/readiness-f07-first-run/receipt.json",
        JSON.stringify(
          {
            passed: true,
            signup:
              "Locally verified identity; real signup requires separate live acceptance",
            provider: "synthetic transport; actual Chromium target actions",
            emptyAccount: true,
            invalidKeyRecovery: true,
            invalidLoginRecovery: true,
            loginSavedEncrypted: true,
            preflight: true,
            firstRun: run.id,
            independentlyObservedAttempts: 2,
            correctControl: "street persists",
            finding: feed.items[0].id,
            evidenceReadable: true,
            targetCleanup: true,
            sessionCleanup: true,
            credentialCleanup: true,
          },
          null,
          2,
        ),
      );
    } finally {
      await browser.close();
      await target.close();
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  },
);
