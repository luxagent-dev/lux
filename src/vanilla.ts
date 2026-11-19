import { randomUUID } from "node:crypto";
import { APIError } from "openai";
import { PostgresStore, database } from "./postgres.ts";
import { accountProvider } from "./account-openai.ts";
import { readLogin } from "./login-credentials.ts";
import { recordModelUsage, runCost } from "./costs.ts";
import { ensure, redact } from "./domain.ts";
import { providerTurnError } from "./provider.ts";
import type { Run } from "./domain.ts";
import type { AgentsAPI } from "./provider.ts";

async function attachSession(
  store: PostgresStore,
  run: Run,
  session: Awaited<ReturnType<AgentsAPI["createVanilla"]>>,
) {
  const current = await store.get("run", run.id);
  await store.query(
    `INSERT INTO lux_sessions(session_id,run_id,owner,attempt_id,phase)
     VALUES($1,$2,$3,$4,'explore') ON CONFLICT DO NOTHING`,
    [session.id, run.id, store.owner, run.sessionAttempt],
  );
  ensure(
    (
      await store.query(
        "SELECT 1 FROM lux_sessions WHERE session_id=$1 AND run_id=$2 AND owner=$3",
        [session.id, run.id, store.owner],
      )
    ).rowCount === 1,
    "Provider session ownership conflict.",
    409,
  );
  await recordModelUsage(
    store,
    run,
    run.sessionAttempt!,
    session.id,
    "__session__",
    session.status,
    session.usage,
  );
  await store.update("run", run.id, {
    sessionId: session.id,
    explorerSessionId: session.id,
    sessionCreating: false,
    state: ["stopping", "pausing"].includes(current.state)
      ? current.state
      : "running",
    vanillaStartedAt: run.vanillaStartedAt || new Date().toISOString(),
  });
  await store.event(run.id, "Agent started in a hosted sandbox.");
}

async function start(store: PostgresStore, run: Run, api: AgentsAPI) {
  if (run.sessionCreating) {
    const found = await api.findAttempt(
      run.sessionAttempt!,
      Date.parse(run.createdAt),
    );
    if (found) return attachSession(store, run, found);
    // An uncertain create result must not start a second paid sandbox.
    // Keep checking until the provider confirms whether one exists.
    return;
  }
  const login = await readLogin(store, run.snapshot.project.id);
  const attempt = randomUUID();
  run = await store.update("run", run.id, {
    sessionCreating: true,
    sessionAttempt: attempt,
    vanillaStartedAt: new Date().toISOString(),
  });
  const input = `${run.snapshot.agent.task}\n\nProject: ${run.snapshot.project.origin}${login ? "\nTest login is in LUX_TEST_USERNAME and LUX_TEST_PASSWORD in your environment." : ""}`;
  try {
    const session = await api.createVanilla(
      input,
      run.id,
      attempt,
      login,
      run.model,
      run.snapshot.agent.systemPrompt,
    );
    await attachSession(store, run, session);
  } catch (error) {
    if (
      error instanceof APIError &&
      error.status &&
      error.status >= 400 &&
      error.status < 500 &&
      error.status !== 408
    )
      await store.update("run", run.id, {
        state: "failed",
        sessionCreating: false,
        error: "OpenAI could not start the hosted agent.",
      });
    // A network error can mean the session exists. Reconcile by attempt ID.
  }
}

async function finish(store: PostgresStore, run: Run, api: AgentsAPI) {
  if (!run.sessionId) {
    if (run.sessionCreating && run.sessionAttempt) {
      const found = await api.findAttempt(
        run.sessionAttempt,
        Date.parse(run.createdAt),
      );
      if (found) {
        await attachSession(store, run, found);
        return finish(store, await store.get("run", run.id), api);
      }
      return;
    }
    await store.update("run", run.id, {
      state: "stopped",
      completedAt: new Date().toISOString(),
    });
    return;
  }
  let session;
  try {
    session = await api.retrieve(run.sessionId);
  } catch (error) {
    if (!(error instanceof APIError) || error.status !== 404) throw error;
  }
  if (session) {
    await recordModelUsage(
      store,
      run,
      run.sessionAttempt!,
      run.sessionId,
      "__session__",
      session.status,
      session.usage,
    );
    if (session.status === "idle") {
      const turn = await api.latestTurn(run.sessionId);
      if (turn)
        await recordModelUsage(
          store,
          run,
          run.sessionAttempt!,
          run.sessionId,
          turn.id,
          turn.status,
          turn.usage,
        );
    }
    if (!["idle", "failed"].includes(session.status)) {
      await api.cancel(run.sessionId);
      return;
    }
    try {
      await api.delete(run.sessionId);
    } catch (error) {
      if (!(error instanceof APIError) || error.status !== 404) throw error;
    }
  }
  await store.query(
    "UPDATE lux_sessions SET closed=true WHERE owner=$1 AND run_id=$2 AND session_id=$3",
    [store.owner, run.id, run.sessionId],
  );
  await store.update("run", run.id, {
    state: run.vanillaResult ? "completed" : "stopped",
    completedAt: new Date().toISOString(),
  });
  await store.event(run.id, "Hosted sandbox was removed.");
}

async function step(store: PostgresStore, run: Run, injectedAPI?: AgentsAPI) {
  const expired =
    Date.parse(run.createdAt) + (run.snapshot.agent.maxMinutes + 10) * 60000 <=
    Date.now();
  if (
    (expired &&
      ["queued", "running", "paused", "pausing"].includes(run.state)) ||
    (["queued", "running"].includes(run.state) && run.deadline <= Date.now())
  ) {
    await store.update("run", run.id, {
      state: "stopping",
      stopReason: "Time limit reached",
    });
    return;
  }
  const api =
    injectedAPI || (await accountProvider(store, run.state !== "queued", run));
  if (run.state === "queued") return start(store, run, api);
  if (["stopping", "cleaning"].includes(run.state))
    return finish(store, run, api);
  if (run.state === "pausing") {
    if (run.sessionCreating) return start(store, run, api);
    if (run.sessionId) {
      const session = await api.retrieve(run.sessionId);
      if (!["idle", "failed"].includes(session.status)) {
        await api.cancel(run.sessionId);
        return;
      }
    }
    await store.transaction(async () => {
      if ((await store.get("run", run.id)).state !== "pausing") return;
      await store.update("run", run.id, { state: "paused" });
      await store.event(run.id, "Run paused.");
    });
    return;
  }
  if (run.state !== "running" || !run.sessionId) return;
  const session = await api.retrieve(run.sessionId);
  await recordModelUsage(
    store,
    run,
    run.sessionAttempt!,
    run.sessionId,
    "__session__",
    session.status,
    session.usage,
  );
  const turn = ["idle", "failed"].includes(session.status)
    ? await api.latestTurn(run.sessionId)
    : null;
  if (turn)
    await recordModelUsage(
      store,
      run,
      run.sessionAttempt!,
      run.sessionId,
      turn.id,
      turn.status,
      turn.usage,
    );
  if (session.status === "failed" || turn?.status === "failed") {
    const error = redact(
      providerTurnError(turn?.error),
      Object.values((await readLogin(store, run.snapshot.project.id)) || {}),
    );
    await store.update("run", run.id, {
      state: "stopping",
      error,
      stopReason: "Agent session failed",
    });
    await store.event(run.id, error);
    return;
  }
  const cost = await runCost(store, run);
  const budget = run.prepaidBudgetCents || run.snapshot.agent.maxCostCents;
  if (
    cost.meteringUnknown ||
    cost.totalEstimatedMicros + 10000 >= budget * 10000
  ) {
    await store.update("run", run.id, {
      state: "stopping",
      stopReason: cost.meteringUnknown
        ? "Cost usage is unavailable"
        : "Projected cost limit reached",
    });
    return;
  }
  if (session.status !== "idle") return;
  if (!turn) return;
  const answer =
    turn?.status === "completed"
      ? await api.finalAnswer(run.sessionId, turn.id)
      : "";
  await store.update("run", run.id, {
    state: "stopping",
    ...(answer ? { vanillaResult: answer.slice(0, 20000) } : {}),
    stopReason: answer
      ? "Agent finished task"
      : "Agent ended without a final answer",
  });
  await store.event(
    run.id,
    answer ? "Agent finished its task." : "Agent ended without a final answer.",
  );
}

export async function dispatchVanilla(
  limit = 5,
  startWork = true,
  injectedAPI?: AgentsAPI,
) {
  const runs = await database().query(
    `SELECT owner,id FROM lux_records WHERE kind='run'
     AND data->'snapshot'->'agent'->>'mode'='vanilla'
     AND data->>'state' IN ('queued','running','pausing','paused','stopping','cleaning')
     AND ($2::boolean OR data->>'state'<>'queued')
     ORDER BY coalesce((data->>'vanillaCheckedAt')::bigint,0),sequence LIMIT $1`,
    [limit, startWork],
  );
  await Promise.all(
    runs.rows.map(async (row) => {
      const store = new PostgresStore(row.owner);
      try {
        const run = await store.get("run", row.id);
        await store.update("run", run.id, { vanillaCheckedAt: Date.now() });
        await step(store, run, injectedAPI);
      } catch {
        // Keep the run for the next dispatch. A failed provider call cannot
        // authorize a second session or skip cleanup.
        console.error(
          "Hosted agent reconciliation needs another attempt.",
          row.id,
        );
      }
    }),
  );
}
