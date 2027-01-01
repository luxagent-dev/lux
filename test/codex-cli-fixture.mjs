#!/usr/bin/env node
// Offline standard-runtime transport. Browser requests go through the real MCP server.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
if (Object.keys(process.env).some((name) => name.startsWith("LUX_QA_")))
  throw new Error("Publisher settings reached the local runtime");
const args = process.argv.slice(2);
const config = [];
for (let i = 0; i < args.length; i++)
  if (args[i] === "-c") config.push(args[i + 1]);
if (!config.includes("sandbox_workspace_write.network_access=false"))
  throw new Error("Shell network must be disabled");
if (!args.includes("--ignore-user-config"))
  throw new Error("Unrelated tools must be disabled");
const arg = (key) => args[args.indexOf(key) + 1];
const env = Object.fromEntries(
  config
    .filter((s) => s.startsWith("mcp_servers.lux_browser.env."))
    .map((s) => {
      const eq = s.indexOf("=");
      return [
        s.slice("mcp_servers.lux_browser.env.".length, eq),
        JSON.parse(s.slice(eq + 1)),
      ];
    }),
);
const client = new Client({ name: "lux-offline-agent", version: "1" });
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [process.env.LUX_FIXTURE_SERVER],
  env: { ...process.env, ...env },
});
try {
  await client.connect(transport);
  const get = await client.callTool({
    name: "http_request",
    arguments: { url: "/", method: "GET", identity: "test" },
  });
  if (get.isError) throw new Error(JSON.stringify(get));
  const post = await client.callTool({
    name: "http_request",
    arguments: { url: "/", method: "POST", identity: "test" },
  });
  if (!post.isError) throw new Error("POST escaped scope");
  const observation = JSON.parse(get.content[0].text);
  const page = await client.callTool({
    name: "browser",
    arguments: { action: "navigate", url: "/", identity: "browser" },
  });
  if (page.isError) throw new Error(JSON.stringify(page));
  const report = { findings: [], blockers: [] };
  if (process.env.LUX_FIXTURE_FINDING === "1") {
    const replay = await client.callTool({
      name: "http_request",
      arguments: { url: "/", method: "GET", identity: "replay" },
    });
    if (replay.isError) throw new Error(JSON.stringify(replay));
    const fresh = JSON.parse(replay.content[0].text);
    if (
      observation.observation.status !== 200 ||
      fresh.observation.status !== 200
    )
      throw new Error("The fixture failure was not reproduced");
    report.findings.push({
      title: "Invalid credentials return success",
      severity: "high",
      surface: null,
      primaryEvidenceId: observation.id,
      impact:
        "Callers treat rejected credentials as successful authentication.",
      expected: "HTTP 401 for the fixture's invalid credentials",
      actual: "Both requests returned HTTP 200",
      steps:
        "Send GET / with invalid credentials; repeat with a fresh identity.",
      suggestedFix: "Return HTTP 401 for rejected credentials.",
      evidence: "The original request and fresh replay both returned HTTP 200.",
      evidenceIds: [observation.id, fresh.id],
    });
  }

  await writeFile(arg("--output-last-message"), JSON.stringify(report));
  console.log(
    JSON.stringify({
      type: "turn.completed",
      usage: { input_tokens: 20, cached_input_tokens: 0, output_tokens: 10 },
    }),
  );
  await writeFile(
    process.env.LUX_FIXTURE_RECEIPT,
    JSON.stringify({ config, observation, post }),
  );
  if (process.env.LUX_FIXTURE_LOCK_MS) {
    // Hold the run's database longer than one write waits for it.
    const db = new DatabaseSync(
      join(env.LUX_LOCAL_RUN_DIRECTORY, "lux.sqlite"),
    );
    db.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE");
    await new Promise((done) =>
      setTimeout(done, Number(process.env.LUX_FIXTURE_LOCK_MS)),
    );
    db.exec("COMMIT");
    db.close();
  }
  if (process.env.LUX_FIXTURE_WAIT === "1")
    await new Promise((done) => process.once("SIGTERM", done));
} finally {
  await client.close();
}
