import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

// Run the real synthetic check script against a local app and Axiom ingest
// endpoint, and prove what reaches Axiom when the app is healthy, when it
// fails, and when the account could start paid runs.
const run = promisify(execFile);
let healthStatus = 200;
let tokenScopes = ["read", "write", "cleanup"];
type Event = {
  tier: string;
  passed: boolean;
  failed: string;
  skipped: string;
  reason: string;
};
const events: Event[] = [];
let authorization = "";
const server = createServer((req, res) => {
  const path = new URL(req.url!, "http://fixture").pathname;
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    if (path === "/v1/ingest/lux-synthetics") {
      authorization = req.headers.authorization || "";
      events.push(...(JSON.parse(body) as Event[]));
      return res
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ ingested: 1, failed: 0 }));
    }
    if (path === "/api/health")
      return res
        .writeHead(healthStatus, { "content-type": "application/json" })
        .end(JSON.stringify({ status: healthStatus === 200 ? "ok" : "down" }));
    if (path === "/api/v1/tokens")
      return res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify([
          {
            name: "Synthetic checks",
            scopes: tokenScopes,
            revoked_at: null,
            expires_at: new Date(Date.now() + 90 * 86_400_000).toISOString(),
          },
        ]),
      );
    if (["/home", "/pricing", "/privacy", "/terms", "/support"].includes(path))
      return res
        .writeHead(200, { "content-type": "text/html" })
        .end("<!doctype html><html><body>Lux</body></html>");
    res.writeHead(404).end();
  });
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const address = server.address();
assert(address && typeof address === "object");
const origin = `http://127.0.0.1:${address.port}`;

async function check(tier: "quick" | "full") {
  const dir = await mkdtemp(join(tmpdir(), "lux-synthetics-"));
  const env = {
    ...process.env,
    LUX_SYNTHETIC_DIR: dir,
    LUX_SYNTHETIC_ORIGIN: origin,
    LUX_SYNTHETIC_API_TOKEN: "lux_fixture_token",
    LUX_SYNTHETIC_INGEST_ENDPOINT: `${origin}/v1/ingest/lux-synthetics`,
    LUX_SYNTHETIC_INGEST_TOKEN: "xaat-fixture",
    LUX_SYNTHETIC_CLERK_SECRET_KEY: "",
  };
  const exit = await run(process.execPath, ["scripts/synthetics.ts", tier], {
    env,
  }).then(
    () => 0,
    (error: { code: number }) => error.code,
  );
  const latest = JSON.parse(
    await readFile(join(dir, `latest-${tier}.json`), "utf8"),
  );
  return { exit, latest, dir };
}

const receipts = [];

events.length = 0;
const healthy = await check("quick");
assert.equal(healthy.exit, 0);
assert.equal(authorization, "Bearer xaat-fixture");
assert.equal(events.length, 1);
assert.equal(events[0]!.tier, "quick");
assert.equal(events[0]!.passed, true);
assert.equal(healthy.latest.reported, "sent");
receipts.push({ case: "healthy quick check", events: [...events] });

events.length = 0;
healthStatus = 500;
const down = await check("quick");
assert.equal(down.exit, 1);
assert.equal(events.length, 1);
assert.equal(events[0]!.passed, false);
assert.equal(events[0]!.failed, "health");
assert.match(events[0]!.reason, /^health: GET \/api\/health returned 500/);
const [failureDir] = await readdir(join(down.dir, "failures"));
const saved = JSON.parse(
  await readFile(
    join(down.dir, "failures", failureDir!, "result.json"),
    "utf8",
  ),
);
assert.equal(saved.passed, false);
receipts.push({ case: "health returns 500", events: [...events] });
healthStatus = 200;

events.length = 0;
tokenScopes = ["read", "write", "run", "cleanup"];
const risky = await check("full");
assert.equal(risky.exit, 1);
assert.equal(events.length, 1);
assert.equal(events[0]!.failed, "token cannot start runs");
assert.match(
  events[0]!.reason,
  /Revoke run access on this account's tokens: Synthetic checks\./,
);
assert.equal(
  events[0]!.skipped,
  "API reads, project create and delete, MCP tools, signed-in app",
);
receipts.push({ case: "account token can start runs", events: [...events] });

server.close();
await mkdir("test-results", { recursive: true });
await writeFile(
  "test-results/synthetics-report.json",
  JSON.stringify(
    {
      command: "node test/synthetics-report-http.ts",
      expected:
        "Each pass sends one Axiom event. A failure names the failed step and reason. A run-capable token fails the full check before any write.",
      receipts,
    },
    null,
    2,
  ),
);
console.log("Synthetic report checks passed.");
