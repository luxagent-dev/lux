import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { connect, createServer } from "node:net";
import type { Socket } from "node:net";
import { performanceDatabase } from "./performance-database.ts";
import { createHostedHTTPFixture } from "./hosted-http-fixture.ts";
import { once } from "node:events";
import { digest } from "../src/secrets.ts";
// Failures: the database rejects connections because the hosting plan's quota
// is spent, and Lux answers with a generic 500, so agents report that Lux is
// not responding; an MCP tool call fails at the transport instead of returning
// a readable error result; a new MCP connection fails without a reason; the
// REST API hides the cause; the provider's plan and billing text reaches
// customers; Lux keeps failing after the database recovers.
const quotaMessage =
  "Your account or project has exceeded the quota. Upgrade your plan to increase limits.";
const database = await performanceDatabase({ isolation: "database" });
process.env.LUX_TEST_DATABASE_URL = database.url;

// A TCP proxy in front of PostgreSQL. While down, it refuses new sessions the
// way Neon does when a plan quota is spent, and drops open sessions.
const target = new URL(database.url);
const sockets = new Set<Socket>();
let down = false;
function errorResponse(message: string) {
  const fields = Buffer.concat(
    [
      ["S", "FATAL"],
      ["V", "FATAL"],
      ["C", "XX000"],
      ["M", message],
    ]
      .map(([key, value]) => Buffer.from(`${key}${value}\0`))
      .concat(Buffer.from("\0")),
  );
  const header = Buffer.alloc(5);
  header.write("E", 0);
  header.writeInt32BE(fields.length + 4, 1);
  return Buffer.concat([header, fields]);
}
const proxy = createServer((client) => {
  sockets.add(client);
  client.on("close", () => sockets.delete(client));
  client.on("error", () => client.destroy());
  if (down) {
    client.on("data", (packet) => {
      // Decline TLS, then reject the startup message.
      if (packet.length === 8 && packet.readInt32BE(4) === 80877103)
        client.write("N");
      else client.end(errorResponse(quotaMessage));
    });
    return;
  }
  const server = connect(Number(target.port || 5432), target.hostname);
  sockets.add(server);
  server.on("close", () => sockets.delete(server));
  server.on("error", () => client.destroy());
  client.on("close", () => server.destroy());
  server.on("close", () => client.destroy());
  client.pipe(server).pipe(client);
});
proxy.listen(0, "127.0.0.1");
await once(proxy, "listening");
const address = proxy.address();
assert(address && typeof address === "object");
const proxyPort = address.port;
const setDown = (value: boolean) => {
  down = value;
  if (value) for (const socket of sockets) socket.destroy();
};

let app: Awaited<ReturnType<typeof createHostedHTTPFixture>> | undefined;
const clients: Client[] = [];
const checks: string[] = [];
try {
  app = await createHostedHTTPFixture((databaseURL) => {
    const url = new URL(databaseURL);
    url.hostname = "127.0.0.1";
    url.port = String(proxyPort);
    return { DATABASE_URL: url.toString() };
  });
  const owner = `clerk:user_token_journey_${randomUUID()}`;
  const bearer = `lux_${randomBytes(32).toString("base64url")}`;
  await app.pool.query(
    "INSERT INTO lux_customer_tokens(id,owner,name,token_hash,scopes,expires_at) VALUES($1,$2,'Database unavailable fixture',$3,$4,now()+interval '1 hour')",
    [randomUUID(), owner, digest(bearer), ["read", "write"]],
  );
  const mcp = async () => {
    const client = new Client({ name: "database-fixture", version: "1" });
    clients.push(client);
    await client.connect(
      new StreamableHTTPClientTransport(new URL(app!.origin + "/mcp"), {
        requestInit: { headers: { authorization: `Bearer ${bearer}` } },
      }),
    );
    return client;
  };
  const call = async (client: Client) => {
    const result = await client.callTool({
      name: "lux_get_projects",
      arguments: {},
    });
    const content = result.content as { type: string; text?: string }[];
    return {
      isError: !!result.isError,
      ...(JSON.parse(content[0]?.text || "null") as {
        status: number;
        code?: string;
        error?: string;
      }),
    };
  };
  const rest = () =>
    fetch(app!.origin + "/api/v1/projects", {
      headers: { authorization: `Bearer ${bearer}` },
    });
  const assertReadable = (error: unknown) => {
    assert.equal(typeof error, "string");
    assert.match(error as string, /database/i);
    assert.doesNotMatch(error as string, /quota|plan|upgrade/i);
  };

  const agent = await mcp();
  const healthy = await call(agent);
  assert.equal(healthy.isError, false);
  assert.equal(healthy.status, 200);
  assert.equal((await rest()).status, 200);
  checks.push("Healthy database: MCP and REST reads succeed");

  setDown(true);
  const failed = await call(agent);
  assert.equal(failed.isError, true);
  assert.equal(failed.status, 503);
  assert.equal(failed.code, "database_unavailable");
  assertReadable(failed.error);
  checks.push(
    "Database over quota: an MCP tool call returns a readable error result",
  );

  await assert.rejects(mcp(), (error: Error) => {
    assertReadable(error.message);
    return true;
  });
  checks.push("Database over quota: a new MCP connection gives the reason");

  const response = await rest();
  assert.equal(response.status, 503);
  const body = (await response.json()) as { code?: string; error?: string };
  assert.equal(body.code, "database_unavailable");
  assertReadable(body.error);
  checks.push("Database over quota: REST returns 503 database_unavailable");

  setDown(false);
  const recovered = await call(agent);
  assert.equal(recovered.isError, false);
  assert.equal(recovered.status, 200);
  checks.push("Database recovered: the same MCP connection works again");

  await mkdir("test-results/database-unavailable", { recursive: true });
  await writeFile(
    "test-results/database-unavailable/http-receipt.json",
    JSON.stringify(
      {
        passed: true,
        synthetic: true,
        productionServer: true,
        command: "node test/database-unavailable-http.ts",
        simulatedDatabaseError: quotaMessage,
        failedToolResult: failed,
        restBody: body,
        checks,
      },
      null,
      2,
    ),
  );
  console.log(checks.join("\n"));
} catch (error) {
  console.error(`Passed before failing: ${checks.join("; ") || "none"}`);
  throw error;
} finally {
  for (const client of clients) await client.close().catch(() => {});
  setDown(false);
  await app?.close();
  await new Promise((resolve) => proxy.close(resolve));
  await database.close();
}
