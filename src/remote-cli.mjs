#!/usr/bin/env node
import { resolveAdvancedCommand } from "./advanced-command.ts";
import { login, logout, serverConnection } from "./cli-server.ts";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";

const help = `Usage: lux <command>

  login <server>               Sign in to a Lux server with an API token
  logout                       Forget the saved sign-in on this computer
  launch <URL> [JSON]          Create, configure, and start in one request
  api METHOD /path [JSON]      Call any API operation in one command
  agents                       List agents
  feed                         List suggested fixes
  findings                     List findings
  run <agent-id>               Start with the agent’s saved target and limits
  status <run-id>               Read a run and its findings
  pause|resume|stop <run-id>    Control a run
  message <run-id> <text>      Guide a running agent
  models                      List accepted models
  model <agent> [model]       Read or change an agent model
  default-model [model|reset] Read, set or reset the account default
  config get|set|unset default-model [model]
  METHOD /path [--data JSON]   Call any public API operation
  connector <command>          Run tests on a private network (connector --help)

To choose a model and execution in one request:
  api PATCH /agents/<ID> '{"model":"gpt-6-luna","execution":"local_worker"}'
To copy an agent: api POST /agents/<ID>/copy '{"name":"Copy","start":true}'
Use execution "local_worker" with local Lux and Podman, or "openai_hosted".
List model choices with models. Launch with --model <model>.
If a model change lists agents switching from Lux credits to a provider key,
check the key name and schedule status for each agent. To confirm, repeat
the request with confirmScheduleChanges set to the returned revision.
If schedules is empty, repeat the request without confirmScheduleChanges.
Use keys to list billing accounts, key <agent> <alias|reset> to set an agent,
and default-key <provider> <alias> to set a default. Launch or run with --key <alias>.

lux login reads the token from standard input. LUX_API_TOKEN and LUX_URL
override the saved sign-in; LUX_URL defaults to https://luxagent.dev.
Output is JSON. --data @file reads a JSON file.
maxCostCents is a projected stop threshold; delayed usage can exceed it.
After an uncertain write, reuse --idempotency-key KEY and the same body.
`;

export async function remoteCli(args = process.argv.slice(2)) {
  if (!args.length || ["help", "--help", "-h"].includes(args[0])) {
    process.stdout.write(help);
    return;
  }
  const options = {};
  const positional = [];
  for (let index = 0; index < args.length; index++) {
    if (
      ["--data", "--idempotency-key", "--model", "--key"].includes(args[index])
    ) {
      const key = args[index];
      if (options[key] !== undefined || args[index + 1] === undefined)
        throw Error(`Supply ${key} once with a value.`);
      options[key] = args[++index];
    } else if (args[index].startsWith("--")) {
      throw Error(`Unknown option: ${args[index]}`);
    } else positional.push(args[index]);
  }
  if (positional[0] === "login" || positional[0] === "logout") {
    if (Object.keys(options).length)
      throw Error(`lux ${positional[0]} takes no options.`);
    const result = await (positional[0] === "login" ? login : logout)(
      positional.slice(1),
    );
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    return;
  }
  const { base, token } = await serverConnection();
  const [command, target, ...rest] = positional;
  if (options["--model"] !== undefined && command !== "launch")
    throw Error("Use --model with launch, or model <agent> <model>.");
  if (
    command === "launch" &&
    options["--model"] !== undefined &&
    options["--data"] !== undefined
  )
    throw Error("Choose --model or --data for launch settings.");
  if (command === "launch" && options["--model"] !== undefined && rest.length)
    throw Error("Choose --model or positional JSON for launch settings.");
  if (options["--key"] !== undefined && !["launch", "run"].includes(command))
    throw Error("Use --key with launch or run, or key <agent> <alias>.");
  let method, path, body;
  const advancedText =
    command === "launch" && options["--data"] !== undefined
      ? `launch ${target} ${options["--data"].startsWith("@") ? await readFile(options["--data"].slice(1), "utf8") : options["--data"]}`
      : command === "launch" && options["--model"] !== undefined
        ? `launch ${target} --model ${JSON.stringify(options["--model"])}`
        : [
              "model",
              "default-model",
              "config",
              "models",
              "keys",
              "key",
              "default-key",
            ].includes(command)
          ? [
              command,
              ...positional.slice(1).map((part) => JSON.stringify(part)),
            ].join(" ")
          : positional.join(" ");
  const advanced = await resolveAdvancedCommand(
    advancedText,
    async (name) => {
      const response = await fetch(new URL("/api/v1/history/search", base), {
        method: "POST",
        body: JSON.stringify({ kind: "agent", name, pageSize: 2 }),
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        redirect: "error",
        signal: AbortSignal.timeout(30000),
      });
      const data = await response.json();
      if (!response.ok)
        throw Error(data.error || "Could not resolve the agent.");
      return data.items;
    },
    { showsScheduleChanges: true },
  );
  if (advanced) ({ method, path, body } = advanced);
  else if (["agents", "findings", "feed"].includes(command)) {
    if (target) throw Error(`${command} does not accept an argument.`);
    method = command === "agents" ? "GET" : "POST";
    path = command === "agents" ? "/agents" : "/findings/search";
    body =
      command === "feed"
        ? { actionableOnly: true }
        : command === "findings"
          ? {}
          : undefined;
  } else if (
    ["run", "status", "pause", "resume", "stop", "message"].includes(command)
  ) {
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(target || ""))
      throw Error("Supply an agent or run UUID.");
    if (command !== "message" && rest.length)
      throw Error("Unexpected extra arguments.");
    if (command === "run") {
      method = "POST";
      path = `/agents/${target}/runs`;
      body = {};
    } else if (command === "status") {
      method = "GET";
      path = `/runs/${target}`;
    } else {
      method = "POST";
      path = `/runs/${target}/control`;
      body = { command };
      if (command === "message") {
        const message = rest.join(" ").trim();
        if (!message || message.length > 10000)
          throw Error("Supply a message of at most 10,000 characters.");
        body.message = message;
      }
    }
  } else {
    method = command?.toUpperCase();
    if (
      !["GET", "POST", "PUT", "PATCH", "DELETE"].includes(method) ||
      !target ||
      rest.length
    )
      throw Error("Use help to see the commands.");
    path = target;
  }
  if (options["--data"] !== undefined && command !== "launch") {
    if (body !== undefined && command !== "run" && command !== "findings")
      throw Error("Use METHOD /path to supply a custom body.");
    const input = options["--data"];
    body = JSON.parse(
      input.startsWith("@") ? await readFile(input.slice(1), "utf8") : input,
    );
  }
  if (options["--key"] !== undefined) {
    const id = options["--key"];
    if (!/^[a-z][a-z0-9_-]{0,39}$/.test(id))
      throw Error("Use a saved key alias, such as acme.");
    if (command === "launch") {
      if (body.agent.providerKeyId !== undefined)
        throw Error("Choose the billing key once.");
      body.agent.providerKeyId = id;
    } else {
      if (body?.providerKeyId !== undefined)
        throw Error("Choose the billing key once.");
      body = { ...body, providerKeyId: id };
    }
  }
  if (method === "GET" && body !== undefined)
    throw Error("GET does not accept a body.");
  if (!path.startsWith("/") || path.startsWith("//") || /[\\\r\n#]/.test(path))
    throw Error("Supply an API path starting with one slash.");
  const url = new URL(`/api/v1${path}`, base);
  if (url.origin !== base.origin || !url.pathname.startsWith("/api/v1/"))
    throw Error("The path must stay within the public API.");
  const headers = {
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
  };
  let key;
  if (["POST", "PATCH"].includes(method)) {
    key = options["--idempotency-key"] || randomUUID();
    if (!/^[A-Za-z0-9_-]{16,100}$/.test(key))
      throw Error(
        "Idempotency keys need 16–100 letters, digits, underscores, or hyphens.",
      );
    headers["idempotency-key"] = key;
  } else if (options["--idempotency-key"])
    throw Error("Idempotency keys apply to POST and PATCH requests.");
  let response;
  try {
    response = await fetch(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(30000),
    });
  } catch {
    throw Error(
      method === "GET"
        ? "Request failed. No retry was made."
        : `The request outcome is unknown. No retry was made.${key ? ` Reuse --idempotency-key ${key} with the same request.` : " Inspect saved state before repeating this operation."}`,
    );
  }
  const text = await response.text();
  let result;
  try {
    result = text ? JSON.parse(text) : null;
  } catch {
    throw Error(`HTTP ${response.status}: the API returned invalid JSON.`);
  }
  if (!response.ok) {
    if (
      response.status === 409 &&
      result?.code === "schedule_payment_confirmation_required"
    )
      throw Error(JSON.stringify(result, null, 2));
    const message =
      typeof result?.error === "string" ? result.error : "Request rejected";
    throw Error(
      `HTTP ${response.status}: ${message}${key ? ` (idempotency key: ${key})` : ""}`,
    );
  }
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
}
