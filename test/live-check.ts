import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/store.ts";
import { Runner } from "../src/runner.ts";
import { AgentsAPI } from "../src/provider.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { createTarget } from "./target.ts";

assert.ok(process.env.OPENAI_API_KEY, "OPENAI_API_KEY is required");
const directory = await mkdtemp(join(tmpdir(), "lux-live-"));
const target = await createTarget(),
  store = new Store(directory),
  api = new AgentsAPI(process.env.OPENAI_API_KEY),
  runner = new Runner(store, api);
const runs: string[] = [];
await runner.begin();
try {
  for (const correct of [false, true]) {
    const path = correct ? "/api/correct/login" : "/api/login";
    const project = store.insert(
      "project",
      projectSchema.parse({
        name: correct ? "Correct behavior" : "Known login defect",
        origin: target.origin,
        allowLocal: true,
        notes: "Invalid credentials must return HTTP 401.",
      }),
    );
    const agent = store.insert(
      "agent",
      agentSchema.parse({
        projectId: project.id,
        name: correct ? "Check expected rejection" : "Check login screen",
        task: correct
          ? "Send invalid credentials to /api/correct/login and check the response. Invalid credentials must return HTTP 401. Expected validation is not a bug. Record coverage and finish."
          : "Test the login screen at /login using the browser. Submit invalid@example.test and a generated password. Invalid credentials must return HTTP 401. Inspect the network evidence. If a bug exists, record it with a status assertion. The verifier can replay the same invalid login through POST /api/login.",
        maxActions: 60,
        maxMinutes: 5,
        rules: [
          { path, methods: ["POST"], effect: "session" },
          ...(correct ? [] : [{ path: "/login", methods: ["GET"] }]),
        ],
      }),
    );
    const run = await runner.startRun(agent.id);
    runs.push(run.id);
    let last = "";
    const until = Date.now() + 300000;
    while (Date.now() < until) {
      const current = store.get("run", run.id);
      const event = store.forRun("event", run.id).at(-1)?.message || "";
      if (`${current.state}:${event}` !== last) {
        last = `${current.state}:${event}`;
        console.log(
          `${correct ? "Correct" : "Defect"}: ${current.state} — ${event}`,
        );
      }
      if (
        ["completed", "stopped", "blocked", "failed", "paused"].includes(
          current.state,
        )
      )
        break;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    const result = store.get("run", run.id),
      findings = store.forRun("finding", run.id);
    await mkdir("test-results", { recursive: true });
    await writeFile(
      `test-results/live-${correct ? "correct" : "defect"}.json`,
      JSON.stringify(
        {
          run: result,
          findings,
          evidence: store.forRun("evidence", run.id),
          events: store.forRun("event", run.id),
        },
        null,
        2,
      ),
    );
    assert.equal(result.state, "completed", result.error || result.stopReason);
    assert.equal(
      findings.filter((f) => f.status === "confirmed").length,
      correct ? 0 : 1,
    );
    if (!correct)
      assert.ok(
        store
          .forRun("evidence", run.id)
          .some((e) => e.kind === "browser_network"),
      );
  }
  console.log(
    "Live Luna verification passed: known bug confirmed; correct behavior produced no false finding.",
  );
} finally {
  for (const id of runs) {
    const run = store.get("run", id);
    for (const sessionId of new Set(
      [run.sessionId, run.explorerSessionId, ...run.verifierSessionIds].filter(
        (v): v is string => Boolean(v),
      ),
    )) {
      await api
        .closeSession(sessionId)
        .catch((error) =>
          console.error(
            "Could not delete test session",
            sessionId,
            error.status || error.message,
          ),
        );
    }
  }
  await runner.close();
  store.close();
  await target.close();
  console.log(`Local test evidence: ${directory}`);
}
