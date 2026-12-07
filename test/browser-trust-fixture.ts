// Run with NODE_EXTRA_CA_CERTS set, as the hosted sandbox does. Node trusts the
// certificate; Chromium must trust it too for requests it sends itself.
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "./sqlite-store.ts";
import { Runner } from "../src/runner.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";

const server = createServer(
  {
    key: readFileSync(process.env.LUX_TLS_KEY!),
    cert: readFileSync(process.env.NODE_EXTRA_CA_CERTS!),
  },
  (req, res) => {
    if (req.url === "/api") return res.end("Trusted");
    res.setHeader("content-type", "text/html");
    res.end(
      '<p id="result">Waiting</p><script>fetch("/api").then(r => r.text(), () => "Rejected").then(t => { result.textContent = t; });</script>',
    );
  },
);
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `https://localhost:${(server.address() as { port: number }).port}`;
const store = new Store(await mkdtemp(join(tmpdir(), "lux-browser-trust-")));
const runner = new Runner(store);
try {
  const project = store.insert(
    "project",
    projectSchema.parse({ origin, allowLocal: true }),
  );
  const agent = store.insert(
    "agent",
    agentSchema.parse({
      mode: "first",
      projectId: project.id,
      name: "Trust",
      task: "Load the page.",
      rules: [{ path: "/*", methods: ["GET"] }],
    }),
  );
  const run = await runner.startRun(agent.id);
  store.update("run", run.id, { state: "running" });
  run.state = "running";
  await runner.executor.browserAction(run, {
    identity: "browser",
    action: "navigate",
    url: origin + "/",
  });
  await runner.executor.browserAction(run, {
    identity: "browser",
    action: "wait",
    selector: "#result:text('Trusted')",
  });
  assert.equal(
    await runner.executor
      .identity(run, "browser")
      .page!.locator("#result")
      .textContent(),
    "Trusted",
  );
} finally {
  await runner.executor.browser?.close();
  server.close();
}
