import { createServer } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
const allowed = new Set([
  "browser",
  "read_evidence",
  "register_cleanup",
  "verify_cleanup",
]);
export function browserMcpHTTP(
  client: Pick<Client, "listTools" | "callTool">,
  token: string,
) {
  return createServer(async (req, res) => {
    const actual = Buffer.from(req.headers.authorization || ""),
      expected = Buffer.from("Bearer " + token);
    if (
      actual.length !== expected.length ||
      !timingSafeEqual(actual, expected)
    ) {
      res.writeHead(403).end();
      return;
    }
    if (req.url === "/health") {
      res
        .writeHead(200, { "content-type": "application/json" })
        .end('{"ready":true}');
      return;
    }
    if (req.url !== "/mcp" || req.method !== "POST") {
      res.writeHead(405).end();
      return;
    }
    const server = new Server(
      { name: "lux-isolated-browser", version: "1" },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler(ListToolsRequestSchema, async () => {
      const result = await client.listTools();
      return {
        ...result,
        tools: result.tools.filter((t) => allowed.has(t.name)),
      };
    });
    server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      if (!allowed.has(request.params.name))
        throw new Error("Browser tool is unavailable.");
      return client.callTool(request.params, undefined, {
        timeout: 55000,
        signal: extra.signal,
      });
    });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    try {
      let body = "";
      for await (const chunk of req) {
        body += chunk;
        if (Buffer.byteLength(body) > 65536) throw Error("Request too large");
      }
      res.on("close", () => {
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, JSON.parse(body));
    } catch {
      if (!res.headersSent)
        res.writeHead(400).end('{"error":"Invalid browser request"}');
    }
  });
}
