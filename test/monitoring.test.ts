// Failure modes: heartbeat sent before failed reconciliation; heartbeat failures
// change cron success; redirects leak the monitor URL token; missing settings
// perform network requests; database credentials appear in public health output.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { reportCronHeartbeat } from "../src/monitoring.ts";

test("external heartbeat is optional, bounded and never follows redirects", async () => {
  let requests = 0;
  const server = createServer((_req, res) => {
    requests++;
    res.writeHead(302, {
      Location: "http://127.0.0.1:1/private-monitor-token",
    });
    res.end();
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    assert.equal(await reportCronHeartbeat(undefined), "disabled");
    assert.equal(requests, 0);
    assert.equal(
      await reportCronHeartbeat("http://untrusted.example.test/token"),
      "invalid",
    );
    const address = server.address() as { port: number };
    assert.equal(
      await reportCronHeartbeat(`http://127.0.0.1:${address.port}/token`),
      "failed",
    );
    assert.equal(requests, 1);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
