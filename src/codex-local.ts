import { removePublisherSettings } from "./publisher-environment.ts";
import { isDefaultScope } from "./scope.ts";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdir, readFile, writeFile, appendFile } from "node:fs/promises";
import { resolve } from "node:path";
import * as z from "zod";
import { Store } from "./sqlite-store.ts";
import { Runner } from "./runner.ts";
import {
  agentSchema,
  projectSchema,
  ensure,
  redact,
  type Run,
  MODEL,
} from "./domain.ts";
import { testingInstructions } from "./agent-instructions.ts";
import { nativeTask } from "./native-execution.ts";
import {
  evidenceReportSchema,
  saveAutonomousFindings,
} from "./autonomous-findings.ts";
import { modelEstimate } from "./costs.ts";

// The published lux package bundles the browser server next to this code as
// native-browser-server.mjs; a source checkout runs the TypeScript file.
const BROWSER_SERVER = resolve(
  import.meta.dirname,
  import.meta.filename.endsWith(".ts")
    ? "native-browser-server.ts"
    : "native-browser-server.mjs",
);
import { terminalRun } from "./run-transitions.ts";

const localReportSchema = evidenceReportSchema.extend({
  findings: z
    .array(
      evidenceReportSchema.shape.findings.element.extend({
        evidenceIds: z.array(z.string().uuid()).min(1).max(10),
      }),
    )
    .max(50),
});

export async function runCodexLocal(input: {
  directory: string;
  project: z.infer<typeof projectSchema>;
  agent: z.infer<typeof agentSchema>;
  localProvider?: string;
  model?: string;
}) {
  const restricted =
    !isDefaultScope(input.agent.rules) ||
    input.agent.strictBrowserScope ||
    input.agent.requireCleanup;
  ensure(
    !restricted || (!input.agent.software && input.agent.mcpTools.length === 0),
    "Locked HTTP/browser runs cannot enable CLI or external MCP tools. Those tools have independent network access. Use Lux’s HTTP and browser tools for this run.",
  );
  const { directory } = input;
  const reportSchema = localReportSchema.extend({
    findings: localReportSchema.shape.findings.max(input.agent.maxFindings),
  });
  const workspace = resolve(directory, "work");
  const outputs = resolve(workspace, "outputs");
  const store = new Store(directory);
  const runner = new Runner(store);
  let run: Run | undefined;
  let child: ReturnType<typeof spawn> | undefined;
  let force: ReturnType<typeof setTimeout> | undefined;
  let poll: ReturnType<typeof setInterval> | undefined;
  let stopped = false;
  let cost = 0;
  const secrets = [
    process.env.OPENAI_API_KEY || "",
    process.env.CODEX_API_KEY || "",
    process.env.LUX_TEST_USERNAME || "",
    process.env.LUX_TEST_PASSWORD || "",
    ...(input.agent.software?.credentials.map(
      (c) => process.env[`LUX_TARGET_SOFTWARE_${c.variable}`] || "",
    ) || []),
  ];
  const stop = () => {
    if (stopped) return;
    stopped = true;
    // End the agent first: saving the state can wait on, or fail for, a busy database.
    if (child?.pid) {
      child.kill("SIGTERM");
      force = setTimeout(() => {
        try {
          process.kill(-child!.pid!, "SIGKILL");
        } catch {
          /* Already released. */
        }
      }, 5000);
      force.unref();
    }
    try {
      if (run && !terminalRun(store.get("run", run.id).state))
        store.update("run", run.id, { state: "stopping" });
    } catch {
      /* The final state is saved when the agent exits. */
    }
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    ensure(
      store.claim(runner.owner),
      "Another process owns this local directory.",
      409,
    );
    ensure(
      store.list("run").length === 0,
      "Use a new output directory. Existing evidence is retained.",
      409,
    );
    await mkdir(outputs, { recursive: true, mode: 0o700 });
    const project = store.insert("project", input.project);
    const agent = store.insert("agent", {
      ...input.agent,
      projectId: project.id,
    });
    run = await runner.startRun(agent.id);
    store.update("run", run.id, {
      state: "running",
      agentReportVersion: 2,
      prompts: undefined,
      ...(input.model ? { model: input.model } : {}),
    });
    run = store.get("run", run.id);
    const schemaPath = resolve(directory, "report-schema.json");
    const answerPath = resolve(directory, "agent-report.json");
    await writeFile(schemaPath, JSON.stringify(z.toJSONSchema(reportSchema)), {
      mode: 0o600,
    });
    const env = {
      LUX_LOCAL_RUN_DIRECTORY: directory,
      LUX_BROWSER_RUN_ID: run.id,
      LUX_BROWSER_OUTPUT_DIR: outputs,
      LUX_TEST_USERNAME: process.env.LUX_TEST_USERNAME || "",
      LUX_TEST_PASSWORD: process.env.LUX_TEST_PASSWORD || "",
    };
    const config = [
      'approval_policy="never"',
      "sandbox_workspace_write.network_access=false",
      "sandbox_workspace_write.exclude_slash_tmp=true",
      "sandbox_workspace_write.exclude_tmpdir_env_var=true",
      'web_search="disabled"',
      "features.multi_agent=false",
      "features.apps=false",
      'shell_environment_policy.inherit="core"',
      'shell_environment_policy.exclude=["OPENAI_API_KEY","CODEX_API_KEY","LUX_*","HTTP_PROXY","HTTPS_PROXY","ALL_PROXY"]',
      `mcp_servers.lux_browser.command=${JSON.stringify(process.execPath)}`,
      `mcp_servers.lux_browser.args=${JSON.stringify([BROWSER_SERVER])}`,
      "mcp_servers.lux_browser.required=true",
      ...Object.entries(env).map(
        ([name, value]) =>
          `mcp_servers.lux_browser.env.${name}=${JSON.stringify(value)}`,
      ),
    ];
    const args = [
      "exec",
      "--ignore-user-config",
      "--ignore-rules",
      "--ephemeral",
      "--skip-git-repo-check",
      "--sandbox",
      "workspace-write",
      "--cd",
      workspace,
      "--json",
      "--output-schema",
      schemaPath,
      "--output-last-message",
      answerPath,
      "--model",
      input.model || run.model || MODEL,
      ...config.flatMap((value) => ["-c", value]),
      ...(input.localProvider
        ? ["--oss", "--local-provider", input.localProvider]
        : []),
      "-",
    ];
    const prompt =
      testingInstructions(input.agent.systemPrompt).replaceAll(
        "/workspace/outputs",
        outputs,
      ) +
      "\n" +
      nativeTask(run).replaceAll("/workspace/outputs", outputs) +
      `\nUse Lux MCP tools for all target access. Direct shell networking is disabled. Reproduce each bug before reporting it. Each finding must reference saved observation evidenceIds returned by those tools. Report at most ${input.agent.maxFindings} reproducible bugs with meaningful user impact. If none qualifies, return empty findings and explain any access blocker. Do not call unavailable tools or attempt to bypass the access boundary.`;

    console.log(JSON.stringify({ runId: run.id, directory, runtime: "codex" }));
    child = spawn("codex", args, {
      cwd: workspace,
      env: {
        ...removePublisherSettings({ ...process.env }),
        ...(process.env.OPENAI_API_KEY
          ? { CODEX_API_KEY: process.env.OPENAI_API_KEY }
          : {}),
      },
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    });
    const exited = new Promise<number>((done, fail) => {
      child!.once("error", fail);
      child!.once("close", (code) => done(code ?? 1));
    });
    child.stdin!.on("error", () => {});
    child.stdin!.end(prompt);
    let stderr = "";
    child.stderr!.on("data", (data) => {
      stderr = redact((stderr + String(data)).slice(-16000), secrets);
    });
    const lines = createInterface({ input: child.stdout! });
    let logQueue = Promise.resolve();
    lines.on("line", (line) => {
      logQueue = logQueue
        .then(async () => {
          await appendFile(
            resolve(directory, "runtime.jsonl"),
            redact(line, secrets) + "\n",
            { mode: 0o600 },
          );
          let event;
          try {
            event = JSON.parse(line);
          } catch {
            return;
          }
          if (
            event.type === "turn.completed" &&
            event.usage &&
            !input.localProvider
          ) {
            const estimate = modelEstimate(
              {
                ...event.usage,
                input_tokens_details: {
                  cached_tokens: event.usage.cached_input_tokens || 0,
                },
              },
              run!.billing?.modelPrice,
            );
            cost += estimate?.micros || 0;
            if (cost >= (run!.snapshot.agent.maxCostCents || 100) * 10000)
              stop();
          }
        })
        .catch(() => stop());
    });
    let checked = Date.now();
    poll = setInterval(() => {
      if (Date.now() >= run!.deadline) return stop();
      try {
        store.claim(runner.owner);
        if (store.get("run", run!.id).state === "stopping") stop();
        checked = Date.now();
      } catch {
        // The database can be busy for a while. A claim lasts 30 seconds, so
        // try again, and end the agent before another process can take over.
        if (Date.now() - checked >= 20000) stop();
      }
    }, 250);
    const code = await exited.catch((cause) => {
      stderr = redact(String(cause), secrets);
      return 1;
    });
    await logQueue;
    clearTimeout(force);
    let error: string | undefined;
    if (!stopped) {
      try {
        ensure(code === 0, stderr || "Codex could not complete the run.");
        const answer = redact(await readFile(answerPath, "utf8"), secrets);
        await writeFile(answerPath, answer, { mode: 0o600 });
        const report = reportSchema.parse(JSON.parse(answer));
        ensure(
          !store.get("run", run.id).uncertainWrite,
          "A target write has an unknown result. Review evidence before another run.",
        );
        await saveAutonomousFindings(
          store,
          run,
          JSON.stringify(report),
          secrets,
        );
        const resources = store.forRun("resource", run.id);
        ensure(
          resources.every((resource) => resource.state === "complete"),
          "Target cleanup is incomplete. Review the saved resource records.",
        );
        if (report.blockers.length) error = report.blockers.join("\n");
      } catch (cause) {
        error = redact(
          cause instanceof Error ? cause.message : String(cause),
          secrets,
        );
      }
    }
    if (
      store
        .forRun("resource", run.id)
        .some((resource) => resource.state !== "complete")
    )
      error =
        "Target cleanup is incomplete. Review the saved resource records.";
    store.update("run", run.id, {
      state: error ? "blocked" : stopped ? "stopped" : "completed",
      completedAt: new Date().toISOString(),
      ...(error ? { error } : {}),
      stopReason: stopped
        ? "Run stopped or limit reached"
        : "Agent finished testing",
    });
    const report = {
      run: store.get("run", run.id),
      findings: store.forRun("finding", run.id),
      evidence: store.forRun("evidence", run.id),
      events: store.forRun("event", run.id),
      resources: store.forRun("resource", run.id),
      modelEstimatedMicros: cost,
      runtimeLog: resolve(directory, "runtime.jsonl"),
    };
    await writeFile(
      resolve(directory, "report.json"),
      JSON.stringify(redact(report, secrets), null, 2),
      { mode: 0o600 },
    );
    console.log(
      JSON.stringify({
        state: report.run.state,
        report: resolve(directory, "report.json"),
      }),
    );
    return error ? 1 : stopped ? 130 : 0;
  } finally {
    clearInterval(poll);
    clearTimeout(force);
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    if (child?.exitCode === null && child.signalCode === null) stop();
    await runner.close();
    store.close();
  }
}
