import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { performanceDatabase } from "./performance-database.ts";
import { createHostedHTTPFixture } from "./hosted-http-fixture.ts";
import { digest } from "../src/secrets.ts";
// Failures: an agent sends an expired, revoked or unknown connection token and
// Lux answers 401 without saying the token was rejected, so the agent client
// cannot tell that it must refresh or sign in again; an API token rejection
// differs from a connection token rejection; a request with no token is
// wrongly labeled as a rejected token; the sign-in metadata location is lost;
// the description breaks the header's quoted-string rules; the message tells
// the person to connect for the first time instead of reconnecting; MCP and
// REST disagree; a valid token stops working.
const database = await performanceDatabase();
process.env.LUX_TEST_DATABASE_URL = database.url;
let app: Awaited<ReturnType<typeof createHostedHTTPFixture>> | undefined;
const checks: string[] = [];
const observed: Record<
  string,
  { status: number; challenge: string | null; error?: string }
> = {};
try {
  app = await createHostedHTTPFixture();
  const owner = `clerk:user_token_journey_${randomUUID()}`;
  const valid = `lux_${randomBytes(32).toString("base64url")}`;
  await app.pool.query(
    "INSERT INTO lux_customer_tokens(id,owner,name,token_hash,scopes,expires_at) VALUES($1,$2,'Expired connection fixture',$3,$4,now()+interval '1 hour')",
    [randomUUID(), owner, digest(valid), ["read"]],
  );
  const send = async (path: "/mcp" | "/api/v1/projects", bearer?: string) => {
    const response = await fetch(app!.origin + path, {
      method: path === "/mcp" ? "POST" : "GET",
      headers: {
        ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
        ...(path === "/mcp"
          ? {
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
            }
          : {}),
      },
      ...(path === "/mcp"
        ? {
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/list",
            }),
          }
        : {}),
    });
    const body = (await response.json().catch(() => ({}))) as {
      error?: string;
    };
    return {
      status: response.status,
      challenge: response.headers.get("www-authenticate"),
      error: body.error,
    };
  };
  const metadata = (path: string) =>
    `resource_metadata="${app!.origin}/.well-known/oauth-protected-resource${path === "/mcp" ? "/mcp" : "/api/v1"}"`;
  // RFC 6750 error_description: %x20-21 / %x23-5B / %x5D-7E inside quotes.
  const quoted = /error_description="[\x20\x21\x23-\x5B\x5D-\x7E]+"/;

  for (const path of ["/mcp", "/api/v1/projects"] as const) {
    const rejected = {
      // An expired, revoked or unknown connection looks the same to Lux.
      connection: `lux_oauth_${randomBytes(32).toString("base64url")}`,
      apiToken: `lux_${randomBytes(32).toString("base64url")}`,
      malformedConnection: "lux_oauth_short",
    };
    for (const [kind, token] of Object.entries(rejected)) {
      const result = await send(path, token);
      observed[`${path} ${kind}`] = result;
      assert.equal(result.status, 401, `${path} ${kind}`);
      assert(result.challenge, `${path} ${kind} has a challenge`);
      assert(result.challenge.startsWith("Bearer "));
      assert(result.challenge.includes(metadata(path)));
      assert(result.challenge.includes('error="invalid_token"'));
      assert.match(result.challenge, quoted);
      assert.match(result.error || "", /reconnect/i);
    }
    checks.push(`${path}: a rejected token is labeled invalid_token`);

    const missing = await send(path);
    observed[`${path} missing`] = missing;
    assert.equal(missing.status, 401);
    assert(missing.challenge?.includes(metadata(path)));
    assert(!missing.challenge?.includes("error="));
    checks.push(`${path}: a request with no token gets no error label`);

    const accepted = await send(path, valid);
    assert.equal(accepted.status, 200, `${path} valid token`);
    checks.push(`${path}: a valid token still works`);
  }

  await mkdir("test-results/expired-connection", { recursive: true });
  await writeFile(
    "test-results/expired-connection/http-receipt.json",
    JSON.stringify(
      {
        passed: true,
        synthetic: true,
        productionServer: true,
        command: "node test/expired-connection-http.ts",
        observed,
        checks,
      },
      null,
      2,
    ),
  );
  console.log(checks.join("\n"));
} catch (error) {
  console.error(`Passed before failing: ${checks.join("; ") || "none"}`);
  console.error(JSON.stringify(observed, null, 2));
  throw error;
} finally {
  await app?.close();
  await database.close();
}
