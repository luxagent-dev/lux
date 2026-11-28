import { runCodexLocal } from "./codex-local.ts";
import { parseArgs } from "node:util";
import { resolve } from "node:path";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import * as Effect from "effect/Effect";
import { Store } from "./sqlite-store.ts";
import { Runner } from "./runner.ts";
import { AgentsAPI } from "./provider.ts";
import { executionTask } from "./execution-scope.ts";
import {
  agentSchema,
  projectSchema,
  ensure,
  redact,
  type Run,
} from "./domain.ts";
import { ruleSchema } from "./scope.ts";
import { modelEstimate } from "./costs.ts";

const help = `Usage: lux run <url> [--instructions text] [--output directory]
       lux status <directory>
       lux stop <directory>
       lux report <directory>

Options: --config path, --methods GET,HEAD, --allow-local,
         --max-minutes number, --max-cost-cents number, --model name
Use an installed Codex CLI with its own sign-in or OPENAI_API_KEY.
Use --local-provider ollama|lmstudio --model name for local inference.
Lux needs no account or web server.
Model usage is billed by your provider. Reports and evidence stay in the output directory.`;
const ended = (run: Run) =>
  ["completed", "stopped", "failed", "blocked", "paused"].includes(run.state);

export async function localCli(args: string[], suppliedAPI?: AgentsAPI) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      help: { type: "boolean" },
      instructions: { type: "string" },
      output: { type: "string" },
      config: { type: "string" },
      methods: { type: "string" },
      "allow-local": { type: "boolean" },
      "max-minutes": { type: "string" },
      "max-cost-cents": { type: "string" },
      model: { type: "string" },
      "local-provider": { type: "string" },
    },
  });
  if (values.help || !positionals.length) {
    console.log(help);
    return 0;
  }
  const [command, target] = positionals;
  ensure(
    ["run", "status", "stop", "report"].includes(command!),
    "Use run, status, stop, or report.",
  );
  if (command !== "run") {
    ensure(target, "Provide the run directory.");
    if (command === "report") {
      console.log(await readFile(resolve(target, "report.json"), "utf8"));
      return 0;
    }
    const store = new Store(resolve(target));
    try {
      const run = store.list("run").at(-1);
      ensure(run, "No local run found.");
      if (command === "stop" && !ended(run))
        store.update("run", run.id, {
          state: "stopping",
          stopReason: "User stopped the run",
        });
      console.log(JSON.stringify(store.get("run", run.id)));
      return 0;
    } finally {
      store.close();
    }
  }
  ensure(target, "Provide the target URL.");
  const config = values.config
    ? JSON.parse(await readFile(values.config, "utf8"))
    : {};
  const projectInput = projectSchema.parse({
    ...config.project,
    origin: target,
    ...(values["allow-local"] ? { allowLocal: true } : {}),
  });
  const methods = values.methods
    ?.split(",")
    .map((method) => method.trim().toUpperCase());
  const agentInput = agentSchema.parse({
    ...config.agent,
    projectId: randomUUID(),
    mode: "first",
    maxFindings: 1,
    maxMinutes: 30,
    ...(values.instructions ? { task: values.instructions } : {}),
    ...(methods ? { rules: [ruleSchema.parse({ path: "/*", methods })] } : {}),
    ...(values["max-minutes"]
      ? { maxMinutes: Number(values["max-minutes"]) }
      : {}),
    ...(values["max-cost-cents"]
      ? { maxCostCents: Number(values["max-cost-cents"]) }
      : {}),
    ...(!values["local-provider"] && values.model
      ? { model: values.model }
      : {}),
  });

  const directory = resolve(values.output || `.lux/runs/${randomUUID()}`);
  if (!suppliedAPI) {
    ensure(
      !values["local-provider"] ||
        ["ollama", "lmstudio"].includes(values["local-provider"]),
      "Use ollama or lmstudio as the local provider.",
    );
    ensure(
      !values["local-provider"] || values.model,
      "Specify --model for local inference.",
    );
    return runCodexLocal({
      directory,
      project: projectInput,
      agent: agentInput,
      localProvider: values["local-provider"],
      model: values.model,
    });
  }
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const store = new Store(directory);
  const api = suppliedAPI || new AgentsAPI(process.env.OPENAI_API_KEY);
  const runner = new Runner(store, api);
  let run: Run | undefined;
  let active: AbortController | undefined;
  let poll: ReturnType<typeof setInterval> | undefined;
  let stopping = false;
  const stop = () => {
    stopping = true;
    if (run && !ended(store.get("run", run.id)))
      store.update("run", run.id, {
        state: "stopping",
        stopReason: "User stopped the run",
      });
    active?.abort();
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  const usage = new Map<string, number>();
  api.observe = async (session) => {
    const estimate = modelEstimate(session.usage, run?.billing?.modelPrice);
    if (estimate) usage.set(session.id, estimate.micros);
    if (
      run &&
      [...usage.values()].reduce((a, b) => a + b, 0) >=
        (run.snapshot.agent.maxCostCents || 100) * 10000
    ) {
      store.update("run", run.id, {
        state: "stopping",
        stopReason: "Recorded model cost limit reached",
      });
    }
  };
  try {
    ensure(
      store.claim(runner.owner),
      "Another process owns this local run directory.",
      409,
    );
    ensure(
      store.list("run").length === 0,
      "Use a new output directory. Existing run evidence is retained.",
      409,
    );
    const project = store.insert("project", projectInput);
    const agent = store.insert("agent", {
      ...agentInput,
      projectId: project.id,
    });
    run = await runner.startRun(agent.id);
    if (process.env.LUX_TEST_USERNAME && process.env.LUX_TEST_PASSWORD)
      runner.executor.login = {
        projectId: project.id,
        username: process.env.LUX_TEST_USERNAME,
        password: process.env.LUX_TEST_PASSWORD,
      };
    console.log(JSON.stringify({ runId: run.id, directory }));
    poll = setInterval(() => {
      store.claim(runner.owner);
      const current = store.get("run", run!.id);
      if (current.state === "stopping" || Date.now() >= current.deadline) {
        stopping = true;
        active?.abort();
      }
    }, 250);
    while (!ended(store.get("run", run.id))) {
      active = new AbortController();
      const current = store.get("run", run.id);
      if (stopping && !["stopping", "cleaning"].includes(current.state))
        store.update("run", run.id, { state: "stopping" });
      try {
        await Effect.runPromise(
          executionTask(() => runner.step(run!.id)),
          {
            signal: ["stopping", "cleaning"].includes(current.state)
              ? AbortSignal.timeout(120000)
              : active.signal,
          },
        );
      } catch (error) {
        const latest = store.get("run", run.id);
        if (!stopping) {
          store.update("run", run.id, {
            state: "blocked",
            error: runner.executor.redact(String(error)),
          });
          break;
        }
        if (!["stopping", "cleaning"].includes(latest.state))
          store.update("run", run.id, { state: "stopping" });
      }
      active = undefined;
      if (!ended(store.get("run", run.id)))
        await new Promise((done) => setTimeout(done, 100));
    }
    const beforeCleanup = store.get("run", run.id);
    const blocker = ["blocked", "paused", "failed"].includes(
      beforeCleanup.state,
    )
      ? beforeCleanup.error || "The agent could not finish testing."
      : undefined;
    if (blocker && ["blocked", "paused"].includes(beforeCleanup.state)) {
      store.update("run", run.id, { state: "stopping", stopReason: blocker });
      await Effect.runPromise(
        executionTask(() => runner.cleanup(store.get("run", run!.id))),
        { signal: AbortSignal.timeout(120000) },
      );
      store.update("run", run.id, { error: blocker });
    }
    const final = store.get("run", run.id);
    const report = {
      run: final,
      findings: store.forRun("finding", run.id),
      evidence: store.forRun("evidence", run.id),
      events: store.forRun("event", run.id),
      resources: store.forRun("resource", run.id),
      modelEstimatedMicros: [...usage.values()].reduce((a, b) => a + b, 0),
    };
    await writeFile(
      resolve(directory, "report.json"),
      JSON.stringify(runner.executor.redact(report), null, 2),
      { mode: 0o600 },
    );
    if (final.sessionId) {
      await api.cancel(final.sessionId);
      await api.delete(final.sessionId);
    }
    console.log(
      JSON.stringify({
        state: final.state,
        report: resolve(directory, "report.json"),
      }),
    );
    return !blocker && final.state === "completed"
      ? 0
      : !blocker && final.state === "stopped"
        ? 130
        : 1;
  } finally {
    clearInterval(poll);
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    await runner.close();
    store.close();
  }
}

export function localCliError(error: unknown) {
  console.error(
    redact(error instanceof Error ? error.message : String(error), [
      process.env.OPENAI_API_KEY || "",
      process.env.LUX_TEST_USERNAME || "",
      process.env.LUX_TEST_PASSWORD || "",
    ]),
  );
  return 1;
}
