// Failures: a public browser port accepts missing/wrong credentials, exposes
// non-browser tools, loses images or forwards calls across run-owned clients.
import test from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { browserMcpHTTP } from "../src/browser-mcp-http.ts";
test("remote browser MCP authenticates each request and preserves native results", async () => {
  const calls: unknown[] = [];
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
      callTool: async (args) => {
        calls.push(args);
        return {
          content: [
            { type: "text", text: "saved evidence" },
            { type: "image", mimeType: "image/png", data: "AAAA" },
          ],
        };
      },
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
    const result = await client.callTool({
      name: "browser",
      arguments: { action: "inspect" },
    });
    assert(Array.isArray(result.content));
    assert.equal(result.content.length, 2);
    await assert.rejects(client.callTool({ name: "secret", arguments: {} }));
    assert.equal(calls.length, 1);
  } finally {
    await client.close();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});
