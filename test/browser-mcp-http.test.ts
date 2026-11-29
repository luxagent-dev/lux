// Failures: a public browser port accepts missing/wrong credentials or exposes
// non-browser tools.
import test from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { browserMcpHTTP } from "../src/browser-mcp-http.ts";
test("remote browser MCP authenticates requests and restricts tools", async () => {
  const server = browserMcpHTTP(
    {
      listTools: async () => ({
        tools: [
          {
            name: "browser",
            inputSchema: {
              type: "object",
              properties: { action: { type: "string" } },
            },
          },
          { name: "secret", inputSchema: { type: "object" } },
        ],
      }),
      callTool: async () => ({ content: [] }),
    },
    "private-browser-token",
  );
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const address = server.address();
  assert(address && typeof address === "object");
  const url = new URL(`http://127.0.0.1:${address.port}/mcp`);
  const client = new Client({ name: "google-compatible", version: "1" });
  try {
    assert.equal(
      (await fetch(url, { method: "POST", body: "{}" })).status,
      403,
    );
    assert.equal(
      (
        await fetch(url, {
          method: "POST",
          headers: { authorization: "Bearer wrong" },
          body: "{}",
        })
      ).status,
      403,
    );
    await client.connect(
      new StreamableHTTPClientTransport(url, {
        requestInit: {
          headers: { authorization: "Bearer private-browser-token" },
        },
      }),
    );
    assert.deepEqual(
      (await client.listTools()).tools.map((t) => t.name),
      ["browser"],
    );
    await assert.rejects(client.callTool({ name: "secret", arguments: {} }));
  } finally {
    await client.close();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});
