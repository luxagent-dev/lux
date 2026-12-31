import { remoteCli } from "./remote-cli.mjs";
import {
  localModelCommand,
  localModelPreferences,
} from "./local-model-preferences.ts";
import { acceptedModel } from "./model-command.ts";
import { DEFAULT_MODEL, modelProvider } from "./models.ts";
import { parseArgs } from "node:util";
import { resolve } from "node:path";
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { Store } from "./sqlite-store.ts";
import { runCodexLocal } from "./codex-local.ts";
import { agentSchema, projectSchema, ensure, redact } from "./domain.ts";
import { projectRepository } from "./repository-address.ts";
import { ruleSchema } from "./scope.ts";
import { terminalRun } from "./run-transitions.ts";

const help = `Usage: lux run <url> [--instructions text] [--output directory]
       lux status|stop|report <directory>
       lux config get|set|unset default-model [model] --local

Standalone runs need no Lux account or web server. Reports stay in the output directory.
Options: --config path, --methods GET,HEAD, --allow-local,
         --max-minutes number, --max-cost-cents number,
         --max-findings number, --model name
Use an installed Codex CLI with its own sign-in or OPENAI_API_KEY.
Use --local-provider ollama|lmstudio --model name for local inference.
Cost limits use completed-turn usage; in-flight usage can exceed them.

lux login <server> signs in to a Lux server. lux help lists the commands that use it.
lux connector runs tests for a company workspace on a private network.`;

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

// Standalone commands take a target URL or a run directory. Everything else,
// and anything that names a saved agent or run by ID, goes to the Lux server.
function standalone([command, target]: string[]) {
  if (!command || command.startsWith("-")) return true;
  if (command === "run") return target === "--help" || !UUID.test(target || "");
  // Standalone runs save into .lux/runs/<uuid>, so an existing directory wins.
  return (
    ["status", "stop", "report"].includes(command) &&
    (!UUID.test(target || "") || existsSync(target!))
  );
}

export async function localCli(args: string[]) {
  if (args[0] === "config" && args.includes("--local"))
    return localModelCommand(args);
  // Runs on a machine inside a private network; loads only when used.
  if (args[0] === "connector")
    return (await import("./connector-command.ts")).connectorCommand(
      args.slice(1),
    );
  if (!standalone(args) || (args[0] === "run" && args.includes("--key"))) {
    await remoteCli(args);
    return 0;
  }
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
      "max-findings": { type: "string" },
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
      if (command === "stop" && !terminalRun(run.state) && !run.completedAt)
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
  ensure(
    !values["local-provider"] ||
      ["ollama", "lmstudio"].includes(values["local-provider"]),
    "Use ollama or lmstudio as the local provider.",
  );
  ensure(
    !values["local-provider"] || values.model,
    "Specify --model for local inference.",
  );
  const config = values.config
    ? JSON.parse(await readFile(values.config, "utf8"))
    : {};
  const chosenModel = values["local-provider"]
    ? undefined
    : acceptedModel(
        values.model ||
          config.agent?.model ||
          (await localModelPreferences()).model ||
          DEFAULT_MODEL,
      );
  ensure(
    !chosenModel || modelProvider(chosenModel) === "openai",
    "Standalone runs currently support OpenAI models. Use the connected model command for Claude or Gemini.",
  );
  const project = projectSchema.parse({
    ...config.project,
    origin: target,
    ...(values["allow-local"] ? { allowLocal: true } : {}),
  });
  ensure(
    !projectRepository(project),
    "Standalone runs test a running app. To investigate a repository, add it to a Lux server.",
  );
  const methods = values.methods
    ?.split(",")
    .map((method) => method.trim().toUpperCase());
  const maxFindings = Number(
    values["max-findings"] ?? config.agent?.maxFindings ?? 1,
  );
  const agent = agentSchema.parse({
    ...config.agent,
    projectId: randomUUID(),
    mode: maxFindings === 1 ? "first" : "coverage",
    maxFindings,
    maxMinutes: Number(values["max-minutes"] ?? config.agent?.maxMinutes ?? 30),
    ...(values.instructions ? { task: values.instructions } : {}),
    ...(methods ? { rules: [ruleSchema.parse({ path: "/*", methods })] } : {}),
    ...(values["max-cost-cents"]
      ? { maxCostCents: Number(values["max-cost-cents"]) }
      : {}),
    ...(chosenModel ? { model: chosenModel } : {}),
  });
  ensure(
    !agent.software?.clis?.length,
    "Selected CLI catalog binaries require a hosted Linux sandbox. Use an approved package command plan for local testing.",
  );
  return runCodexLocal({
    directory: resolve(values.output || `.lux/runs/${randomUUID()}`),
    project,
    agent,
    localProvider: values["local-provider"],
    model: values["local-provider"] ? values.model : chosenModel,
  });
}

export function localCliError(error: unknown) {
  console.error(
    redact(error instanceof Error ? error.message : String(error), [
      process.env.OPENAI_API_KEY || "",
      process.env.CODEX_API_KEY || "",
      process.env.LUX_TEST_USERNAME || "",
      process.env.LUX_TEST_PASSWORD || "",
    ]),
  );
  return 1;
}
