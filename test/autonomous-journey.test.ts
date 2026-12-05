// Exercise the public setup/run/feed API, real PostgreSQL and private evidence
// storage. Unselected MCP credentials must not reach the session. OpenAI is synthetic; this test never buys model or sandbox time.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { hostedAPI, csrf } from "../src/hosted-api.ts";
import { usageLedger, activeRunCount } from "../src/hosted-runs.ts";
import { dispatchVanilla } from "../src/vanilla.ts";
import { AgentsAPI } from "../src/provider.ts";
import { renderDiscord } from "../src/discord-components.ts";
import { seal } from "../src/secrets.ts";
import { MODEL } from "../src/domain.ts";

test(
  "a URL starts one standard agent and produces an actionable fix feed",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const url = process.env.LUX_TEST_DATABASE_URL!;
    assert.match(new URL(url).pathname, /^\/lux_test_[a-z0-9_]+$/);
    assert(
      process.env.S3_BUCKET && process.env.AWS_ENDPOINT_URL_S3,
      "Use the disposable evidence store.",
    );
    const schema = `journey_${randomUUID().replaceAll("-", "")}`;
    const admin = new Pool({ connectionString: url });
    await admin.query(`CREATE SCHEMA ${schema}`);
    const isolated = new URL(url);
    isolated.searchParams.set("options", `-c search_path=${schema}`);
    Object.assign(process.env, {
      DATABASE_URL: isolated.toString(),
      APP_ORIGIN: "https://lux.test",
      LUX_RUNTIME: "hosted",
      LUX_BILLING_MODE: "",
      LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
      LUX_CSRF_SECRET: "test-only",
      NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "test",
      CLERK_SECRET_KEY: "test",
      CLERK_WEBHOOK_SIGNING_SECRET: "test",
      CRON_SECRET: "test",
      FLY_APP: "",
      FLY_API_TOKEN: "",
      FLY_IMAGE: "",
    });
    const pool = database();
    const store = new PostgresStore(`clerk:journey_${randomUUID()}`);
    const calls: string[] = [];
    let completionItemReads = 0;
    let status = "running";
    let checking = false;
    const summarized = (json: string) =>
      `\`\`\`json\n${json}\n\`\`\`\n\nI checked the address form.\n\n- **Reloads:** two, with \`4B\`.`;
    let blocked = false;
    let partial = false;
    let repair = false;
    const blocker =
      "The browser could not open https://example.com twice. No product behavior was verified.";
    let sessionId = "journey-session";
    let primaryEvidenceId: string | null = null;
    const usage = {
      input_tokens: 100,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens: 50,
      output_tokens_details: { reasoning_tokens: 0 },
      total_tokens: 150,
    };
    const finding = {
      title: "Apartment number disappears after saving",
      severity: "high",
      surface: "https://example.com/addresses",
      impact: "Customers cannot save a complete delivery address.",
      expected: "Apartment 4B remains after reload.",
      actual: "The apartment field is empty after reload.",
      steps:
        "Save apartment 4B and reload. Reproduce with a second disposable address.",
      suggestedFix: "Persist the apartment field when saving an address.",
      evidence:
        "Both save responses omitted apartment 4B and the field was empty after reload.",
    };
    t.mock.method(
      globalThis,
      "fetch",
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const request = new Request(input, init);
        const path = new URL(request.url).pathname;
        assert.equal(new URL(request.url).hostname, "api.openai.com");
        calls.push(`${request.method} ${path}`);
        if (path.includes("/models/")) return Response.json({ id: MODEL });
        if (request.method === "POST" && path === "/v1/agents/sessions") {
          const body = await request.json();
          if (!checking && (!blocked || partial)) {
            const observation = await store.insert("evidence", {
              runId: body.metadata.lux_run,
              phase: "explore",
              kind: "browser",
              contextId: sessionId,
              action: { action: "inspect" },
              observation: { url: finding.surface, body: finding.evidence },
            });
            primaryEvidenceId = observation.id;
          }
          assert.match(body.agent.instructions, /failure-context\.json/);
          assert.equal(body.agent.model, MODEL);
          assert.equal(
            body.environment.env.LUX_TARGET_APP_API,
            repair ? undefined : "private-target-value",
          );
          assert.equal(body.environment.env.LUX_TARGET_UNUSED_MCP, undefined);
          assert(!JSON.stringify(body).includes("private-unused-mcp"));
          assert(
            !body.agent.tools.some(
              (tool: { type: string; server_label?: string }) =>
                tool.type === "mcp" && tool.server_label !== "lux_browser",
            ),
          );
        }
        if (path.endsWith("/traces"))
          return Response.json({
            data: blocked
              ? [
                  {
                    id: "turn",
                    session_id: sessionId,
                    otlp: {
                      resourceSpans: [
                        {
                          attributes: [
                            {
                              key: "password",
                              value: { stringValue: "private-export-password" },
                            },
                            {
                              key: "error.message",
                              value: {
                                stringValue: "net::ERR_CONNECTION_TIMED_OUT",
                              },
                            },
                          ],
                        },
                      ],
                    },
                  },
                ]
              : [],
            has_more: false,
          });
        if (path.endsWith("/artifacts"))
          return Response.json({
            data: [
              {
                id: "artifact-home",
                session_id: sessionId,
                turn_id: "turn",
                path: blocked
                  ? "/workspace/outputs/failure-context.json"
                  : "/workspace/outputs/reproduction.txt",
                size_bytes: 32,
              },
            ],
            has_more: false,
          });
        if (path.endsWith("/artifacts/artifact-home/content"))
          return new Response(
            blocked
              ? JSON.stringify({
                  requestedUrl: "https://example.com",
                  currentUrl: null,
                  error: "Provider supplied no error details.",
                  screenshot: "Unavailable: browser connection failed.",
                })
              : "Reloaded twice: apartment missing",
          );
        if (path.endsWith("/items")) {
          if (new URL(request.url).searchParams.get("order") === "desc")
            completionItemReads++;
          return Response.json({
            data: [
              ...(blocked
                ? [
                    {
                      id: "failed-navigation",
                      type: "computer_use_call",
                      turn_id: "turn",
                      title: "Opening the target",
                      status: "failed",
                      output: null,
                    },
                  ]
                : []),
              {
                id: "answer",
                type: "message",
                role: "assistant",
                phase: "final_answer",
                turn_id: "turn",
                content: [
                  {
                    type: "output_text",
                    // Hosted agents often explain the JSON report after it.
                    text: summarized(
                      JSON.stringify(
                        checking
                          ? {
                              status: "fixed",
                              expected: finding.expected,
                              actual: "Apartment 4B remains after two reloads.",
                              steps: finding.steps,
                              evidence:
                                "Two fresh address reloads retained 4B.",
                              blockers: [],
                            }
                          : {
                              findings:
                                blocked && !partial
                                  ? []
                                  : [
                                      {
                                        ...finding,
                                        surface: null,
                                        primaryEvidenceId,
                                      },
                                    ],
                              blockers: blocked ? [blocker] : [],
                            },
                      ),
                    ),
                  },
                ],
              },
            ],
            has_more: false,
          });
        }
        if (path.endsWith("/turns"))
          return Response.json({
            data: [
              {
                id: "turn",
                status: "completed",
                usage,
                created_at: 100,
                started_at: 101,
                completed_at: 102,
              },
            ],
            has_more: false,
          });
        return Response.json({ id: sessionId, status, usage });
      },
    );
    const api = new AgentsAPI("sk-test-never-real");
    const request = async (path: string, body: unknown) =>
      hostedAPI(
        new Request(`https://lux.test/api${path}`, {
          method: "POST",
          headers: {
            origin: "https://lux.test",
            "x-lux-csrf": csrf(store.owner),
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
        }),
        store.owner,
        undefined,
        store,
      );
    try {
      await migrate(pool);
      await store.query(
        "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
        [store.owner, seal("sk-test-never-real", `${store.owner}:openai`)],
      );
      const setup = await (
        await request("/setup", {
          project: {
            origin: "https://example.com",
            credentialEnv: "LUX_TARGET_APP_API",
            mcps: [
              {
                name: "unused",
                url: "https://unused.example.com/mcp",
                credentialEnv: "LUX_TARGET_UNUSED_MCP",
                tools: ["read"],
              },
            ],
          },
        })
      ).json();
      assert.equal(setup.agent.mode, "first");
      assert.equal(setup.agent.maxFindings, 1);
      assert.equal(setup.agent.maxMinutes, 15);
      assert.equal(setup.agent.maxCostCents, 25);
      for (const [name, value] of [
        ["LUX_TARGET_APP_API", "private-target-value"],
        ["LUX_TARGET_UNUSED_MCP", "private-unused-mcp"],
      ])
        await store.query(
          "INSERT INTO lux_secrets(owner,project_id,name,value) VALUES($1,$2,$3,$4)",
          [
            store.owner,
            setup.project.id,
            name,
            seal(value!, `${store.owner}:${setup.project.id}:${name}`),
          ],
        );
      const response = await request(`/agents/${setup.agent.id}/runs`, {});
      assert.equal(response.status, 201);
      const run = await response.json();
      assert((await usageLedger(store)).reservedMinutes > 0);
      assert.equal(
        (
          await store.query(
            "SELECT count(*)::int AS count FROM lux_jobs WHERE run_id=$1",
            [run.id],
          )
        ).rows[0].count,
        0,
      );
      await dispatchVanilla(5, true, api);
      assert.equal((await store.get("run", run.id)).state, "running");
      status = "idle";
      const beforeCompletion = completionItemReads;
      await dispatchVanilla(5, true, api);
      assert.equal(
        completionItemReads - beforeCompletion,
        1,
        "completed answer reuses the items read for the turn",
      );
      await dispatchVanilla(5, false, api);
      const completed = await store.get("run", run.id);
      assert.equal(completed.state, "completed", completed.stopReason);
      assert.match(completed.vanillaResult!, /Persist the apartment field/);
      assert(!completed.vanillaResult!.startsWith("{"));
      const feed = await (
        await request("/findings/search", { actionableOnly: true })
      ).json();
      assert.equal(feed.total, 1);
      assert.equal(feed.items[0].suggestedFix, finding.suggestedFix);
      const evidence = await store.get(
        "evidence",
        feed.items[0].evidenceIds[0],
      );
      assert.equal(evidence.observation.body, finding.evidence);
      assert(
        (await store.forRun("evidence", run.id)).some(
          (e) => e.kind === "agent_artifact",
        ),
      );
      for (const mode of ["first", "coverage"] as const) {
        const agent = await store.insert("agent", {
          ...setup.agent,
          id: undefined,
          name: `Saved ${mode}`,
          mode,
        });
        const response = await request(`/agents/${agent.id}/runs`, {});
        assert.equal(response.status, 201);
        const migrated = await response.json();
        assert.equal(migrated.execution, "openai_hosted");
        assert.equal(migrated.snapshot.agent.mode, "vanilla");
        assert.equal(
          (
            await store.query(
              "SELECT count(*)::int AS count FROM lux_jobs WHERE run_id=$1",
              [migrated.id],
            )
          ).rows[0].count,
          0,
        );
        await request(`/runs/${migrated.id}/control`, { command: "stop" });
        await dispatchVanilla(5, false, api);
        assert.equal((await store.get("run", migrated.id)).state, "stopped");
      }
      process.env.LUX_BILLING_MODE = "prepaid";
      const ownKey = await request(`/agents/${setup.agent.id}/preflight`, {
        paymentMethod: "customer_key",
      });
      assert.equal(ownKey.status, 200);
      await assert.rejects(
        request(`/agents/${setup.agent.id}/runs`, { paymentMethod: "prepaid" }),
        /Prepaid runs are unavailable/,
      );
      process.env.LUX_BILLING_MODE = "";
      checking = true;
      sessionId = "check-session";
      status = "running";
      const checkResponse = await request(
        `/findings/${feed.items[0].id}/verify-fix`,
        {},
      );
      assert.equal(checkResponse.status, 201);
      const check = await checkResponse.json();
      assert(check.nativeCheck);
      await dispatchVanilla(5, true, api);
      status = "idle";
      await dispatchVanilla(5, false, api);
      await dispatchVanilla(5, false, api);
      const checked = await store.get("run", check.id);
      assert.equal(checked.state, "completed");
      assert.equal(checked.fixResult?.status, "fixed");
      const resolved = await (
        await request("/findings/search", { actionableOnly: true })
      ).json();
      assert.equal(
        resolved.total,
        0,
        "A successful native fix check removes the suggestion from the actionable feed.",
      );
      checking = false;
      blocked = true;
      status = "running";
      sessionId = "blocked-session";
      const blockedResponse = await request(
        `/agents/${setup.agent.id}/runs`,
        {},
      );
      assert.equal(blockedResponse.status, 201);
      const blockedRun = await blockedResponse.json();
      // Use the production observer, so provider items reach private evidence.
      await dispatchVanilla(5, true);
      status = "idle";
      await dispatchVanilla(5, false);
      assert.equal((await store.get("run", blockedRun.id)).state, "stopping");
      await dispatchVanilla(5, false);
      const ended = await store.get("run", blockedRun.id);
      assert.equal(ended.state, "blocked");
      assert.deepEqual(ended.blockers, [blocker]);
      assert.equal(Number(await activeRunCount(store)), 0);
      await assert.rejects(
        request(`/runs/${ended.id}/control`, { command: "resume" }),
        /Run has already ended/,
      );
      assert.match(ended.error!, /No product behavior was verified/);
      const detail = await (
        await hostedAPI(
          new Request(`https://lux.test/api/runs/${ended.id}`),
          store.owner,
          undefined,
          store,
        )
      ).json();
      assert.equal(detail.run.state, "blocked");
      assert.equal(detail.diagnostics.cleanup.state, "confirmed");
      const trace = (await store.forRun("evidence", ended.id)).find(
        (e) => e.trace?.itemId === "failed-navigation",
      )!;
      assert(trace);
      const retained = await store.get("evidence", trace.id);
      assert.match(
        retained.trace?.preview || "",
        /Provider supplied no error details/,
      );
      const providerDiagnostic = (
        await store.forRun("evidence", ended.id)
      ).find((e) => e.trace?.name === "Provider diagnostics")!;
      assert.match(
        providerDiagnostic.observation.body!,
        /ERR_CONNECTION_TIMED_OUT/,
      );
      assert(
        !providerDiagnostic.observation.body!.includes(
          "private-export-password",
        ),
      );
      assert.match(
        providerDiagnostic.observation.body!,
        /Unavailable: no failure screenshot/,
      );
      const artifacts = await store.forRun("evidence", ended.id);
      assert(
        artifacts.some(
          (e) =>
            e.kind === "agent_artifact" &&
            e.action.path === "/workspace/outputs/failure-context.json",
        ),
      );
      const card = JSON.stringify(
        renderDiscord(
          { text: "", card: { kind: "run", run: ended, report: detail } },
          "https://lux.test",
          "diagnostic-receipt",
        ),
      );
      assert.match(card, /Couldn’t test/);
      assert.match(card, /No product behavior was verified/);
      assert(!card.includes("No confirmed bugs found"));
      assert(calls.includes("DELETE /v1/agents/sessions/blocked-session"));
      partial = true;
      sessionId = "partially-blocked-session";
      status = "running";
      const partialRun = await (
        await request(`/agents/${setup.agent.id}/runs`, {})
      ).json();
      await dispatchVanilla(5, true);
      status = "idle";
      await dispatchVanilla(5, false);
      await dispatchVanilla(5, false);
      assert.equal((await store.get("run", partialRun.id)).state, "blocked");
      const partialFinding = (await store.forRun("finding", partialRun.id))[0]!;
      const partialCheckResponse = await request(
        `/findings/${partialFinding.id}/verify-fix`,
        {},
      );
      assert.equal(partialCheckResponse.status, 201);
      const partialCheck = await partialCheckResponse.json();
      await request(`/runs/${partialCheck.id}/control`, { command: "stop" });
      await dispatchVanilla(5, false);
      partial = false;
      sessionId = "blocked-repair-session";
      status = "running";
      const blockedRepair = await (
        await request(`/agents/${setup.agent.id}/runs`, {})
      ).json();
      await store.update("run", blockedRepair.id, {
        repair: {
          findingId: partialFinding.id,
          repository: "acme/shop",
          baseSha: "a".repeat(40),
          startSha: "a".repeat(40),
          branch: "lux/blocked-test",
          title: finding.title,
          expected: finding.expected,
          actual: finding.actual,
          steps: finding.steps,
          revision: 1,
        },
      });
      repair = true;
      await dispatchVanilla(5, true);
      status = "idle";
      await dispatchVanilla(5, false);
      await dispatchVanilla(5, false);
      const repairEnded = await store.get("run", blockedRepair.id);
      assert.equal(repairEnded.state, "blocked");
      assert.equal(repairEnded.error, blocker);
      assert.equal(repairEnded.repairResult, undefined);
      const ledger = await usageLedger(store);
      assert.equal(ledger.reservedMinutes, 0);
      await dispatchVanilla(5, false, api);
      assert.deepEqual(await usageLedger(store), ledger);
      assert.equal(
        calls.filter((call) => call === "POST /v1/agents/sessions").length,
        5,
      );
      assert(calls.includes("DELETE /v1/agents/sessions/journey-session"));
      await mkdir("test-results/autonomous-journey", { recursive: true });
      await writeFile(
        "test-results/autonomous-journey/receipt.json",
        JSON.stringify(
          {
            passed: true,
            runId: run.id,
            findingId: feed.items[0].id,
            paidCalls: 0,
            blockedRunId: blockedRun.id,
            blockedCleanup: detail.diagnostics.cleanup,
            ledger,
            calls,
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
