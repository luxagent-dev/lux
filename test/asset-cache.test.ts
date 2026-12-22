// Failures: expired bytes remain pinned; refreshed assets never cache again;
// replacing an entry inflates the byte budget; private responses stay cached;
// a site that sets any cookie downloads every file again on each page; a file
// that depends on the cookie is reused after the cookie changes.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/sqlite-store.ts";
import { Executor } from "../src/executor.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";

test("browser refreshes expired assets and caches the replacement", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lux-asset-cache-"));
  const store = new Store(directory);
  let downloads = 0;
  let privateResponse = false;
  const server = createServer((request, response) => {
    if (request.url === "/asset.js") {
      downloads++;
      response.writeHead(200, {
        "Content-Type": "text/javascript",
        "Cache-Control": privateResponse ? "private, max-age=60" : "max-age=60",
      });
      response.end(`window.assetVersion=${downloads};`);
    } else {
      response.writeHead(200, { "Content-Type": "text/html" });
      response.end(
        '<html><body>Cache check<script src="/asset.js"></script></body></html>',
      );
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  const project = store.insert(
    "project",
    projectSchema.parse({ origin, allowLocal: true }),
  );
  const agent = store.insert(
    "agent",
    agentSchema.parse({
      projectId: project.id,
      name: "Cache check",
      task: "Read cached assets",
      maxCostCents: 25,
    }),
  );
  const run = store.insert("run", {
    agentId: agent.id,
    snapshot: { project, agent },
    state: "running",
    phase: "explore",
    deadline: Date.now() + 60000,
    actions: 0,
    verifierSessionIds: [],
  });
  const executor = new Executor(store);
  try {
    const { page, identity } = await executor.page(run, "cache");
    await page.goto(origin);
    assert.equal(downloads, 1);
    await page.reload();
    assert.equal(downloads, 1);
    const asset = identity.assets.get(origin + "/asset.js")!;
    assert(asset);
    asset.expires = 0;
    await page.reload();
    assert.equal(downloads, 2);
    assert.equal(
      await page.evaluate(
        () => (window as unknown as { assetVersion: number }).assetVersion,
      ),
      2,
    );
    await page.reload();
    assert.equal(downloads, 2);
    assert.equal(
      identity.assetBytes,
      identity.assets.get(origin + "/asset.js")!.response.bytes.length,
    );
    identity.assets.get(origin + "/asset.js")!.expires = 0;
    privateResponse = true;
    await page.reload();
    await page.reload();
    assert.equal(downloads, 4);
    assert.equal(identity.assets.size, 0);
    assert.equal(identity.assetBytes, 0);
    await mkdir("test-results", { recursive: true });
    await writeFile(
      "test-results/asset-cache.json",
      JSON.stringify({
        command: "node --test test/asset-cache.test.ts",
        downloads,
        expected: 4,
        replacementVersion: 2,
        remainingCacheBytes: identity.assetBytes,
      }) + "\n",
    );
  } finally {
    await executor.close();
    store.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

test("browser keeps shared assets on a site that sets a cookie", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lux-asset-cookie-"));
  const store = new Store(directory);
  const downloads: Record<string, number> = {};
  const server = createServer((request, response) => {
    const path = request.url!;
    downloads[path] = (downloads[path] || 0) + 1;
    if (path.endsWith(".js")) {
      response.writeHead(200, {
        "Content-Type": "text/javascript",
        "Cache-Control": "public, max-age=60",
        ...(path === "/shared.js" ? {} : { Vary: "Accept-Encoding, Cookie" }),
      });
      return response.end(
        path === "/shared.js"
          ? 'window.shared = "ready";'
          : `window.visitor = ${JSON.stringify(request.headers.cookie)};`,
      );
    }
    response.writeHead(200, {
      "Content-Type": "text/html",
      "Set-Cookie": `visit=${downloads[path]}`,
    });
    response.end(
      '<html><body>Cookies<script src="/shared.js"></script><script src="/visitor.js"></script></body></html>',
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const project = store.insert(
    "project",
    projectSchema.parse({ origin, allowLocal: true }),
  );
  const agent = store.insert(
    "agent",
    agentSchema.parse({
      projectId: project.id,
      name: "Cookie cache check",
      task: "Read cached assets",
      maxCostCents: 25,
    }),
  );
  const run = store.insert("run", {
    agentId: agent.id,
    snapshot: { project, agent },
    state: "running",
    phase: "explore",
    deadline: Date.now() + 60000,
    actions: 0,
    verifierSessionIds: [],
  });
  const executor = new Executor(store);
  try {
    const { page } = await executor.page(run, "cache");
    for (const visit of [1, 2, 3]) {
      await page.goto(origin);
      assert.deepEqual(
        await page.evaluate(() => {
          const { shared, visitor } = window as unknown as {
            shared: string;
            visitor: string;
          };
          return { shared, visitor };
        }),
        { shared: "ready", visitor: `visit=${visit}` },
      );
    }
    assert.equal(downloads["/shared.js"], 1);
    assert.equal(downloads["/visitor.js"], 3);
  } finally {
    await executor.close();
    store.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});
