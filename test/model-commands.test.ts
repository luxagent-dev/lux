// Failures: names with spaces resolve incorrectly; ambiguous names write to the
// wrong agent; arbitrary model IDs reach the API; model commands reset other
// settings; aliases differ across chat and CLI; a lost write is retried; local
// preferences overwrite account settings or allow an unsupported provider.
import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  mkdtemp,
  mkdir,
  rm,
  writeFile,
  readFile,
  chmod,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  executeDiscordCommand,
  parseDiscordCommand,
} from "../src/discord-commands.ts";
import { resolveAdvancedCommand } from "../src/advanced-command.ts";
import {
  discordSlashDefinition,
  discordSlashCommand,
} from "../src/discord-slash.ts";

const id = "11111111-1111-4111-8111-111111111111";

test("CLI and connected chat select models without configuration JSON", async () => {
  const calls: { path: string; method: string; body: any }[] = [];
  const agent = {
    id,
    name: "Checkout tests",
    model: "gpt-6-luna",
    maxMinutes: 5,
  };
  const defaults = {
    maxMinutes: 7,
    execution: "local_worker",
    model: "gpt-6-luna",
  };
  const review = {
    code: "schedule_payment_confirmation_required",
    revision: "a".repeat(64),
    schedules: [
      {
        id,
        name: agent.name,
        from: "prepaid",
        to: "customer_key",
        provider: "google",
        keyName: "Shop",
        scheduled: false,
        execution: "openai_hosted",
      },
    ],
  };
  const reply = (path: string, method = "GET", body?: any) => {
    calls.push({ path, method, body });
    if (path === "/history/search") return { items: [agent] };
    if (path === "/models")
      return {
        models: [
          {
            id: "claude-sonnet-5-5",
            name: "Claude Sonnet 5.5",
            provider: "anthropic",
          },
        ],
      };
    if (path === `/agents/${id}`) {
      if (method === "PATCH") Object.assign(agent, body);
      return agent;
    }
    if (path === "/account/launch-defaults") {
      if (method === "PATCH") Object.assign(defaults, body);
      return defaults;
    }
    if (path === "/setup") return { agent: body.agent };
    throw Error("Unexpected path " + path);
  };
  const server = createServer(async (request, response) => {
    assert.equal(request.headers.authorization, "Bearer lux_synthetic");
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString();
    const body = text ? JSON.parse(text) : undefined;
    response.setHeader("content-type", "application/json");
    if (body?.applyToExistingAgents && !body.confirmScheduleChanges) {
      response.statusCode = 409;
      response.end(JSON.stringify(review));
      return;
    }
    response.end(
      JSON.stringify(
        reply(request.url!.replace("/api/v1", ""), request.method, body),
      ),
    );
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  assert(address && typeof address !== "string");
  const execute = (args: string[], script: string) =>
    promisify(execFile)(process.execPath, [script, ...args], {
      env: {
        ...process.env,
        LUX_API_TOKEN: "lux_synthetic",
        LUX_URL: `http://127.0.0.1:${address.port}`,
      },
      timeout: 15000,
    });
  try {
    // The package's command hands every command over. The other one first decides
    // which commands stay on this computer, so each command is tried there.
    await execute(["models"], "scripts/lux.mjs");
    assert.equal(calls.at(-1)!.path, "/models");
    calls.length = 0;
    const script = "scripts/lux.ts";
    await execute(["models"], script);
    assert.equal(calls.at(-1)!.path, "/models");
    await execute(["model", "Checkout tests", "claude-sonnet-5-5"], script);
    assert.equal(calls.at(-1)!.path, `/agents/${id}`);
    assert.deepEqual(calls.at(-1)!.body, { model: "claude-sonnet-5-5" });
    assert.equal(calls.at(-1)!.method, "PATCH");
    assert.equal(agent.maxMinutes, 5);
    await execute(
      ["config", "set", "default-model", "gemini-4-hydrogen"],
      script,
    );
    assert.equal(calls.at(-1)!.method, "PATCH");
    assert.deepEqual(calls.at(-1)!.body, { model: "gemini-4-hydrogen" });
    assert.equal(defaults.maxMinutes, 7);
    await execute(["default-model", "claude-sonnet-5-5"], script);
    await execute(["config", "get", "default-model"], script);
    assert.equal(calls.at(-1)!.method, "GET");
    await execute(["config", "unset", "default-model"], script);
    assert.deepEqual(calls.at(-1)!.body, { model: null });
    await execute(
      ["launch", "https://example.com", "--model", "gpt-6-luna"],
      script,
    );
    assert.equal(calls.at(-1)!.body.agent.model, "gpt-6-luna");
    const before = calls.length;
    await assert.rejects(
      execute(
        [
          "launch",
          "https://example.com",
          '{"maxMinutes":1}',
          "--model",
          "gpt-6-luna",
        ],
        script,
      ),
    );
    assert.equal(calls.length, before);
    await assert.rejects(execute(["model", id, "unaccepted-model"], script));
    assert.equal(calls.length, before);
    const api = {
      origin: "https://lux.test",
      async request<T>(path: string, method = "GET", body?: unknown) {
        return reply(path, method, body) as T;
      },
    };
    const result = await executeDiscordCommand(
      api,
      parseDiscordCommand('model "Checkout tests" claude-sonnet-5-5'),
      "synthetic_model_command",
    );
    assert.match(result.text, /Claude Sonnet 5.5/);
    assert(!result.text.includes('"projectId"'));
    const changed = await executeDiscordCommand(
      api,
      parseDiscordCommand("default-model gemini-4-hydrogen"),
      "synthetic_default_command",
    );
    assert.match(changed.text, /Gemini 4 Hydrogen/);
    assert.equal(calls.at(-1)!.method, "PATCH");
    const listed = await executeDiscordCommand(
      api,
      parseDiscordCommand("models"),
      "synthetic_models_command",
    );
    assert.match(listed.text, /claude-sonnet-5-5/);
    const bulk = { model: "gemini-4-carbon", applyToExistingAgents: true };
    const command = ["api", "PATCH", "/account/launch-defaults"];
    for (const entry of ["scripts/lux.mjs", script]) {
      await assert.rejects(
        execute([...command, JSON.stringify(bulk)], entry),
        (error: { stderr: string }) => {
          assert.deepEqual(JSON.parse(error.stderr), review);
          return true;
        },
      );
    }
    const confirmed = { ...bulk, confirmScheduleChanges: review.revision };
    const args = [...command, JSON.stringify(confirmed)];
    const count = calls.length;
    await assert.rejects(
      resolveAdvancedCommand(args.join(" "), async () => []),
      /API or CLI/,
    );
    await assert.rejects(
      executeDiscordCommand(
        api,
        parseDiscordCommand(args.join(" ")),
        "synthetic_review",
      ),
      /API or CLI/,
    );
    assert.equal(calls.length, count);
    await execute(args, script);
    assert.deepEqual(calls.at(-1)!.body, confirmed);
    await assert.rejects(
      resolveAdvancedCommand('model "Checkout tests" gpt-6-luna', async () => [
        agent,
        agent,
      ]),
      /ambiguous|unique/,
    );
    await assert.rejects(
      resolveAdvancedCommand('model "Missing" gpt-6-luna', async () => []),
      /not found/i,
    );
    await mkdir("test-results/model-commands", { recursive: true });
    await writeFile(
      "test-results/model-commands/commands.json",
      JSON.stringify(
        {
          command: "node --test test/model-commands.test.ts",
          paidCalls: 0,
          calls,
        },
        null,
        2,
      ),
    );
  } finally {
    await new Promise<void>((done) => server.close(() => done()));
  }
});

test("native Discord commands expose models and defaults", async () => {
  // Model choices moved from the /lux list to the home panel's Default model
  // button; the text commands keep working for @Lux mentions.
  const definition: any = discordSlashDefinition().toJSON();
  for (const name of ["models", "model", "default-model"])
    assert(!definition.options.some((o: any) => o.name === name));
  const { componentCommand } = await import("../src/discord-components.ts");
  assert.equal(componentCommand("lux:account-model"), "default-model");
  assert.equal(
    componentCommand("lux:default-model:anthropic", ["claude-sonnet-5-5"]),
    "default-model claude-sonnet-5-5",
  );
  const text = discordSlashCommand({
    getSubcommand: () => "model",
    getString: (key: string) =>
      key === "agent" ? "Checkout tests" : "claude-sonnet-5-5",
    getInteger: () => null,
  } as any);
  assert.equal(text, 'model "Checkout tests" claude-sonnet-5-5');
});

test("standalone defaults stay local and accept only supported models", async () => {
  const root = await mkdtemp(join(tmpdir(), "lux-model-config-"));
  const execute = (args: string[]) =>
    promisify(execFile)(process.execPath, ["scripts/lux.ts", ...args], {
      env: {
        ...process.env,
        XDG_CONFIG_HOME: root,
        LUX_API_TOKEN: "",
        PATH: join(root, "bin") + ":" + process.env.PATH,
      },
      timeout: 15000,
    });
  try {
    await execute(["config", "set", "default-model", "gpt-6-luna", "--local"]);
    assert.match(
      (await execute(["config", "get", "default-model", "--local"])).stdout,
      /gpt-6-luna/,
    );
    await assert.rejects(
      execute([
        "config",
        "set",
        "default-model",
        "claude-sonnet-5-5",
        "--local",
      ]),
    );
    assert.match(
      (await execute(["config", "get", "default-model", "--local"])).stdout,
      /gpt-6-luna/,
    );
    await mkdir(join(root, "bin"));
    const capture = join(root, "codex-args.json");
    await writeFile(
      join(root, "bin", "codex"),
      `#!${process.execPath}\nimport {writeFileSync} from 'node:fs';\nwriteFileSync(${JSON.stringify(capture)}, JSON.stringify(process.argv.slice(2)));\nprocess.exit(99);\n`,
    );
    await chmod(join(root, "bin", "codex"), 0o700);
    await assert.rejects(
      execute([
        "run",
        "https://example.com",
        "--methods",
        "GET,HEAD",
        "--output",
        join(root, "run"),
      ]),
    );
    const args = JSON.parse(await readFile(capture, "utf8"));
    assert.equal(args[args.indexOf("--model") + 1], "gpt-6-luna");
    await mkdir("test-results/model-commands", { recursive: true });
    await writeFile(
      "test-results/model-commands/local.json",
      JSON.stringify(
        {
          command: "node --test test/model-commands.test.ts",
          savedDefault: "gpt-6-luna",
          actualModelArgument: args[args.indexOf("--model") + 1],
          paidCalls: 0,
        },
        null,
        2,
      ),
    );
    await execute(["config", "unset", "default-model", "--local"]);
    assert.match(
      (await execute(["config", "get", "default-model", "--local"])).stdout,
      /gpt-6.2-sol/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
