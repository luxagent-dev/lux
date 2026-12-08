// Failures: a hosted agent reports a blocker, but copying its saved output
// (failure screenshot or context) fails with a provider error. Then the report
// is never saved, the run keeps polling an idle session until its time limit,
// ends as "Time limit reached" instead of "Testing blocked", hides the blocker
// text, and skips the run.failed notification. Separately, a copy failure must
// still be reported as lost evidence, not silently ignored.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { PostgresStore } from "../src/postgres.ts";
import { agentSchema, projectSchema, UserError } from "../src/domain.ts";
import { reconcileVanillaRun } from "../src/vanilla.ts";
import type { AgentsAPI } from "../src/provider.ts";

const blocker =
  "Could not sign in. Sign-in asked for a code emailed to the account.";
const report = JSON.stringify({ findings: [], blockers: [blocker] });

test(
  "a blocker report stops the run even when saved output cannot be copied",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async () => {
    const url = new URL(process.env.LUX_TEST_DATABASE_URL!);
    assert.match(url.pathname, /^\/lux_test_/);
    const schema = "blocked_" + randomUUID().replaceAll("-", "");
    const admin = new Pool({ connectionString: url.href });
    await admin.query("CREATE SCHEMA " + schema);
    url.searchParams.set("options", "-c search_path=" + schema);
    const pool = new Pool({ connectionString: url.href });
    process.env.LUX_CSRF_SECRET = "synthetic-blocked-report-secret";
    const store = new PostgresStore("blocked:test", pool);
    try {
      await migrate(pool);
      const project = await store.insert(
        "project",
        projectSchema.parse({ origin: "https://example.test" }),
      );
      const agent = await store.insert(
        "agent",
        agentSchema.parse({ projectId: project.id, mode: "vanilla" }),
      );
      const run = await store.insert("run", {
        agentId: agent.id,
        snapshot: { project, agent },
        execution: "openai_hosted",
        state: "running",
        phase: "explore",
        actions: 0,
        verifierSessionIds: [],
        deadline: Date.now() + 15 * 60000,
        cleanPasses: 0,
        discoveryVersion: 1,
        sessionId: "sesn_blocked",
        sessionAttempt: randomUUID(),
      });
      const usage = {
        input_tokens: 1000,
        input_tokens_details: { cached_tokens: 0 },
        output_tokens: 100,
        output_tokens_details: { reasoning_tokens: 0 },
      };
      const turn = {
        id: "turn_blocked",
        session_id: "sesn_blocked",
        status: "completed",
        usage,
        error: null,
        finalAnswer: report,
      };
      let copies = 0;
      let deleted = false;
      const methods: Record<string, unknown> = {
        apiKey: "synthetic-key",
        providerName: "Anthropic",
        retrieve: async () => ({
          id: "sesn_blocked",
          status: deleted ? "terminated" : "idle",
          usage,
        }),
        latestTurn: async () => turn,
        finalAnswer: async () => report,
        listArtifacts: async () => ({
          data: [
            {
              id: "file_screenshot",
              session_id: "sesn_blocked",
              turn_id: "turn_blocked",
              path: "/workspace/outputs/failure-screenshot.png",
              size_bytes: 100,
              created_at: 1,
            },
          ],
          has_more: false,
        }),
        artifactFile: async () => {
          copies++;
          throw new UserError(
            "Anthropic artifact content is unavailable.",
            502,
          );
        },
        cancel: async () => {},
        delete: async () => {
          deleted = true;
          return { deleted: true };
        },
        cleanupAttempt: async () => {},
        observe: undefined,
      };
      const provider = new Proxy(methods, {
        get: (target, name) => {
          if (typeof name !== "string" || name in target)
            return target[name as string];
          throw new Error(`Unexpected provider call: ${name}`);
        },
        set: (target, name, value) => {
          target[name as string] = value;
          return true;
        },
      }) as unknown as AgentsAPI;

      // The first check after the agent finishes must record the report.
      // Cleanup may retry the copy a bounded number of times.
      let checks = 0;
      for (; checks < 6; checks++) {
        const current = await store.get("run", run.id);
        if (
          ["blocked", "failed", "stopped", "completed"].includes(current.state)
        )
          break;
        await reconcileVanillaRun(store, run.id, provider).catch(() => {});
        if (checks === 0) {
          const first = await store.get("run", run.id);
          assert.equal(first.stopReason, "Testing blocked");
          assert.deepEqual(first.blockers, [blocker]);
        }
      }
      const final = await store.get("run", run.id);
      assert.equal(final.state, "blocked");
      assert.equal(final.stopReason, "Testing blocked");
      assert.equal(final.error, blocker);
      assert(deleted, "The idle sandbox must be removed");
      assert(copies >= 1, "Lux must still try to copy the agent's output");
      const events = await store.query(
        "SELECT data->>'message' AS message FROM lux_records WHERE owner=$1 AND kind='event' AND data->>'runId'=$2",
        [store.owner, run.id],
      );
      const messages = events.rows.map((row) => row.message);
      assert(
        messages.includes(
          "Some agent evidence could not be retained before sandbox cleanup.",
        ),
        "Lost evidence must be reported",
      );
      await mkdir("test-results", { recursive: true });
      await writeFile(
        "test-results/blocked-report-stop.json",
        JSON.stringify(
          {
            command:
              "LUX_TEST_DATABASE_URL=<disposable database> node --import ./test/offline-openai.ts --test test/blocked-report-stop.test.ts",
            input: {
              report: JSON.parse(report),
              artifactCopy: "fails with 502",
            },
            checksUntilStopped: checks,
            state: final.state,
            stopReason: final.stopReason,
            blockers: final.blockers,
            copyAttempts: copies,
            events: messages,
          },
          null,
          2,
        ),
      );
    } finally {
      await pool.end();
      await admin.query("DROP SCHEMA " + schema + " CASCADE");
      await admin.end();
    }
  },
);
