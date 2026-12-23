// Keep one standard Lux browser MCP process for the sandbox's lifetime. Hosted
// harnesses without stdio MCP support call it through a loopback-only shell CLI.
import { browserMcpHTTP } from "./browser-mcp-http.ts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { createServer } from "node:http";
import { rename, writeFile } from "node:fs/promises";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { bridgeConfigPath as configPath } from "./sandbox-browser-bridge-config.ts";
export async function serveBridge() {
  const client = new Client({ name: "lux-sandbox-browser", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: "/bin/sh",
    args: ["/workspace/lux-browser/start.sh"],
    env: Object.fromEntries(
      Object.entries(process.env).filter(
        (entry): entry is [string, string] => entry[1] !== undefined,
      ),
    ),
  });
  await client.connect(transport);
  if (process.argv[2] === "http") {
    const token = process.env.LUX_BROWSER_MCP_TOKEN;
    if (!token) throw new Error("Browser authorization is missing.");
    const server = browserMcpHTTP(client, token);
    await new Promise<void>((resolve) =>
      server.listen(8000, "0.0.0.0", resolve),
    );
    await writeFile(configPath, JSON.stringify({ port: 8000 }), {
      mode: 0o600,
    });
    return;
  }
  const token = randomBytes(32).toString("hex");
  const server = createServer(async (request, response) => {
    try {
      const auth = Buffer.from(request.headers.authorization || "");
      const expected = Buffer.from(`Bearer ${token}`);
      if (
        request.method !== "POST" ||
        auth.length !== expected.length ||
        !timingSafeEqual(auth, expected)
      ) {
        response.writeHead(403).end();
        return;
      }
      let body = "";
      for await (const chunk of request) {
        body += chunk;
        if (Buffer.byteLength(body) > 65536)
          throw new Error("Browser request is too large");
      }
      const input = JSON.parse(body);
      const result =
        request.url === "/tools"
          ? await client.listTools()
          : await client.callTool(input, undefined, { timeout: 55000 });
      response
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify(result));
    } catch (error) {
      response
        .writeHead(
          error instanceof McpError && error.code === ErrorCode.RequestTimeout
            ? 504
            : 502,
        )
        .end(JSON.stringify({ error: "Lux browser request failed" }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Browser bridge did not start");
  // Commands can read this file while a restarted server replaces it.
  const ready = `${configPath}.${process.pid}`;
  await writeFile(ready, JSON.stringify({ port: address.port, token }), {
    mode: 0o600,
  });
  await rename(ready, configPath);
  const stop = () => {
    server.close();
    void client.close().finally(() => process.exit(0));
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}
