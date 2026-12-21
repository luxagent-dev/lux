// Keep one standard Lux browser MCP process for the sandbox's lifetime. Hosted
// harnesses without stdio MCP support call it through a loopback-only shell CLI.
import { shellToolText } from "./browser-observation.ts";
import { browserMcpHTTP } from "./browser-mcp-http.ts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { createServer } from "node:http";
import { readFile, writeFile } from "node:fs/promises";
import { randomBytes, timingSafeEqual } from "node:crypto";
const configPath = "/workspace/lux-browser/bridge.json";
async function main() {
  if (!["serve", "http"].includes(process.argv[2] || "")) {
    const config = JSON.parse(await readFile(configPath, "utf8"));
    const operation = process.argv[2];
    const response = await fetch(
      `http://127.0.0.1:${config.port}/${operation === "tools" ? "tools" : "call"}`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${config.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          name: operation,
          arguments: JSON.parse(process.argv[3] || "{}"),
        }),
        signal: AbortSignal.timeout(60000),
      },
    );
    if (response.status === 504)
      throw new Error(
        "This command took longer than 55 seconds, so Lux stopped it. If it used the browser, Lux restarted the browser: navigate again to continue. Sign-in, saved browser data and any recording in progress are gone.",
      );
    if (!response.ok)
      throw new Error(`Lux browser returned HTTP ${response.status}`);
    const result = await response.json();
    for (const [index, part] of (result.content || []).entries()) {
      if (part.type === "image") {
        const path = `/workspace/outputs/browser/observation-${Date.now()}-${index}.${part.mimeType === "image/jpeg" ? "jpg" : "png"}`;
        await writeFile(path, Buffer.from(part.data, "base64"));
        result.content[index] = { type: "text", text: `Screenshot: ${path}` };
      }
    }
    console.log(shellToolText(result));
    if (result.isError) process.exitCode = 1;
    return;
  }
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
  await writeFile(configPath, JSON.stringify({ port: address.port, token }), {
    mode: 0o600,
  });
  const stop = () => {
    server.close();
    void client.close().finally(() => process.exit(0));
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}
void main().catch((error: unknown) => {
  let message = error instanceof Error ? error.message : "Unknown error";
  for (const [name, value] of Object.entries(process.env))
    if (value && /KEY|TOKEN|SECRET|PASSWORD/.test(name))
      message = message.replaceAll(value, "[redacted]");
  console.error("Lux browser bridge failed: " + message.slice(0, 1000));
  process.exitCode = 1;
});
