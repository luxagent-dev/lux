#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";

const help = `Usage: node scripts/lux.mjs <command>

  agents                       List agents
  feed                         List suggested fixes
  findings                     List findings
  run <agent-id>               Start with the agent’s saved target and limits
  status <run-id>               Read a run and its findings
  pause|resume|stop <run-id>    Control a run
  message <run-id> <text>      Guide a running agent
  METHOD /path [--data JSON]   Call any public API operation

To choose a model and execution, GET /agents/<ID>, then PUT /agents/<ID>
with the saved assignment and model/execution fields in --data @agent.json.
Use execution "local_worker" with local Lux and Podman, or "openai_hosted".
The cheapest supported model is "gpt-6-luna". No hosted fallback is started.

Set LUX_API_TOKEN to your Lux API token. LUX_URL defaults to
https://luxagent.dev. Output is JSON. --data @file reads a JSON file.
maxCostCents is a projected stop threshold; delayed usage can exceed it.
After an uncertain write, reuse --idempotency-key KEY and the same body.
`;

async function main() {
  const args = process.argv.slice(2);
  if (!args.length || ["help", "--help", "-h"].includes(args[0])) {
    process.stdout.write(help);
    return;
  }
  const options = {};
  const positional = [];
  for (let index = 0; index < args.length; index++) {
    if (["--data", "--idempotency-key"].includes(args[index])) {
      const key = args[index];
      if (options[key] !== undefined || args[index + 1] === undefined)
        throw Error(`Supply ${key} once with a value.`);
      options[key] = args[++index];
    } else if (args[index].startsWith("--")) {
      throw Error(`Unknown option: ${args[index]}`);
    } else positional.push(args[index]);
  }
  const [command, target, ...rest] = positional;
  let method, path, body;
  if (["agents", "findings", "feed"].includes(command)) {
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
  if (options["--data"] !== undefined) {
    if (body !== undefined && command !== "run" && command !== "findings")
      throw Error("Use METHOD /path to supply a custom body.");
    const input = options["--data"];
    body = JSON.parse(
      input.startsWith("@") ? await readFile(input.slice(1), "utf8") : input,
    );
  }
  if (method === "GET" && body !== undefined)
    throw Error("GET does not accept a body.");
  const base = new URL(process.env.LUX_URL || "https://luxagent.dev");
  if (
    base.username ||
    base.password ||
    base.search ||
    base.hash ||
    base.pathname !== "/"
  )
    throw Error("LUX_URL must be an origin without credentials or a path.");
  if (
    base.protocol !== "https:" &&
    !(
      base.protocol === "http:" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(base.hostname)
    )
  )
    throw Error("LUX_URL requires HTTPS, except for local development.");
  if (!path.startsWith("/") || path.startsWith("//") || /[\\\r\n#]/.test(path))
    throw Error("Supply an API path starting with one slash.");
  const url = new URL(`/api/v1${path}`, base);
  if (url.origin !== base.origin || !url.pathname.startsWith("/api/v1/"))
    throw Error("The path must stay within the public API.");
  const token = process.env.LUX_API_TOKEN?.trim();
  if (!token || /\s/.test(token))
    throw Error("Set LUX_API_TOKEN to your Lux API token.");
  const headers = {
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
  };
  let key;
  if (method === "POST") {
    key = options["--idempotency-key"] || randomUUID();
    if (!/^[A-Za-z0-9_-]{16,100}$/.test(key))
      throw Error(
        "Idempotency keys need 16–100 letters, digits, underscores, or hyphens.",
      );
    headers["idempotency-key"] = key;
  } else if (options["--idempotency-key"])
    throw Error("Idempotency keys apply to POST requests.");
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
    const message =
      typeof result?.error === "string" ? result.error : "Request rejected";
    throw Error(
      `HTTP ${response.status}: ${message}${key ? ` (idempotency key: ${key})` : ""}`,
    );
  }
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
}

main().catch((error) => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});
