import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

// Run the real synthetic check script against a local app and heartbeat
// receiver, and prove what reaches the monitor when the app is healthy, when
// it fails, and when the account could start paid runs.
const run = promisify(execFile);
let healthStatus = 200;
let tokenScopes = ["read", "write", "cleanup"];
const pings: { path: string; body: string }[] = [];
const server = createServer((req, res) => {
  const path = new URL(req.url!, "http://fixture").pathname;
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    if (path.startsWith("/ping/")) {
      pings.push({ path, body });
      return res.writeHead(200).end("OK");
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
    LUX_SYNTHETIC_QUICK_PING_URL: `${origin}/ping/quick`,
    LUX_SYNTHETIC_FULL_PING_URL: `${origin}/ping/full`,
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

pings.length = 0;
const healthy = await check("quick");
assert.equal(healthy.exit, 0);
assert.equal(healthy.latest.passed, true);
assert.deepEqual(
  pings.map((ping) => ping.path),
  ["/ping/quick"],
);
receipts.push({ case: "healthy quick check", pings: [...pings] });

pings.length = 0;
healthStatus = 500;
const down = await check("quick");
assert.equal(down.exit, 1);
assert.deepEqual(
  pings.map((ping) => ping.path),
  ["/ping/quick/fail"],
);
assert.match(pings[0]!.body, /failed health: GET \/api\/health returned 500/);
const failureResult = JSON.parse(
  await readFile(
    join(
      down.dir,
      "failures",
      (
        await import("node:fs/promises").then((fs) =>
          fs.readdir(join(down.dir, "failures")),
        )
      )[0]!,
      "result.json",
    ),
    "utf8",
  ),
);
assert.equal(failureResult.passed, false);
receipts.push({ case: "health returns 500", pings: [...pings] });
healthStatus = 200;

pings.length = 0;
tokenScopes = ["read", "write", "run", "cleanup"];
const risky = await check("full");
assert.equal(risky.exit, 1);
assert.deepEqual(
  pings.map((ping) => ping.path),
  ["/ping/full/fail"],
);
assert.match(
  pings[0]!.body,
  /failed token cannot start runs: Revoke run access on this account's tokens: Synthetic checks\./,
);
assert.deepEqual(
  risky.latest.outcomes
    .filter((o: { status: string }) => o.status === "skipped")
    .map((o: { name: string }) => o.name),
  ["API reads", "project create and delete", "MCP tools", "signed-in app"],
);
receipts.push({ case: "account token can start runs", pings: [...pings] });

server.close();
await mkdir("test-results", { recursive: true });
await writeFile(
  "test-results/synthetics-heartbeat.json",
  JSON.stringify(
    {
      command: "node test/synthetics-heartbeat-http.ts",
      expected:
        "Healthy pass pings the monitor; a failure posts the failed step to /fail; a run-capable token fails the full check before any write.",
      receipts,
    },
    null,
    2,
  ),
);
console.log("Synthetic heartbeat checks passed.");
