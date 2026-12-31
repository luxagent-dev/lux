import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { Runner } from "../src/runner.ts";
import { Store } from "./sqlite-store.ts";
import { startBrowserProxy } from "../src/browser-network.ts";

function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test("parallel updates share 80 MB of browser memory", async (t) => {
  // Other in-flight writes have reserved all but four bytes.
  const budget = { bytes: 79_999_996, buffered: 79_999_996 };
  const results: string[] = [];
  const proxy = await startBrowserProxy(async (_host, _port, req) => {
    try {
      await req!.body(budget);
      results.push("fits");
    } catch (error) {
      results.push((error as Error).message);
    }
    throw new Error("Fixture stops before connecting");
  });
  t.after(() => proxy.close());
  for (const part of ["1234", "12345"]) {
    await new Promise<void>((resolve, reject) => {
      const update = request(
        proxy.server,
        { method: "POST", path: "http://127.0.0.1/update" },
        (res) => {
          res.resume();
          res.on("end", resolve);
        },
      );
      update.on("error", (error: NodeJS.ErrnoException) =>
        error.code === "ECONNRESET" ? resolve() : reject(error),
      );
      update.end(part);
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(budget.buffered, 79_999_996);
  }
  assert.deepEqual(results, ["fits", "Browser transfer limit reached."]);
  assert.equal(budget.bytes, 80_000_005);
});

test(
  "a browser and site can each end a pending response",
  { timeout: 4000 },
  async (t) => {
    const polled = signal();
    const stopped = signal();
    const site = createServer((req, res) => {
      if (req.url === "/poll") {
        res.on("close", () => stopped.resolve());
        polled.resolve();
        return;
      }
      res.write("part");
      setTimeout(() => res.destroy(), 50);
    });
    site.listen(0, "127.0.0.1");
    await once(site, "listening");
    const origin = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
    const proxy = await startBrowserProxy(async () => ({
      address: "127.0.0.1",
      family: 4,
    }));
    t.after(async () => {
      await proxy.close();
      site.closeAllConnections();
      site.close();
    });
    const poll = request(proxy.server, { path: origin + "/poll" });
    poll.on("error", () => {});
    poll.end();
    await polled.promise;
    poll.destroy();
    const ended = signal();
    const partial = request(
      proxy.server,
      { path: origin + "/partial" },
      (res) => {
        res.on("aborted", () => ended.resolve());
        res.on("error", () => {});
        res.resume();
      },
    );
    partial.on("error", () => {});
    partial.end();
    await Promise.all([stopped.promise, ended.promise]);
  },
);

test(
  "partial updates count against the browser budget until the deadline",
  { timeout: 3000 },
  async (t) => {
    const budget = { bytes: 0, buffered: 0 };
    const finished = signal();
    const proxy = await startBrowserProxy(async (_host, _port, req) => {
      try {
        await req!.body(budget, Date.now() + 150);
      } finally {
        finished.resolve();
      }
      throw new Error("Fixture waits for the deadline");
    });
    t.after(() => proxy.close());
    const update = request(proxy.server, {
      method: "POST",
      path: "http://127.0.0.1/update",
      headers: { "content-length": "12" },
    });
    update.on("error", () => {});
    t.after(() => {
      update.destroy();
    });
    update.write("part");
    await finished.promise;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(budget.bytes, 4);
    assert.equal(budget.buffered ?? 0, 0);
  },
);

for (const close of [true, false])
  test(
    close
      ? "a run finishes while a browser update waits for its record"
      : "cleanup starts while a browser update waits for its record",
    { timeout: 5000 },
    async (t) => {
      const directory = await mkdtemp(join(tmpdir(), "lux-request-close-"));
      t.after(() => rm(directory, { recursive: true, force: true }));
      const store = new Store(directory);
      const runner = new Runner(store);
      const received: string[] = [];
      const site = createServer((req, res) => {
        received.push(req.method!);
        res.end();
      });
      site.listen(0, "127.0.0.1");
      await once(site, "listening");
      t.after(() => {
        site.closeAllConnections();
        site.close();
      });
      const origin = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
      const project = store.insert(
        "project",
        projectSchema.parse({ origin, allowLocal: true }),
      );
      const agent = store.insert(
        "agent",
        agentSchema.parse({
          projectId: project.id,
          name: "Page update",
          task: "Save the update.",
        }),
      );
      const run = await runner.startRun(agent.id);
      store.update("run", run.id, { state: "running" });
      run.state = "running";
      const executor = runner.executor;
      const identity = executor.identity(run, "browser");
      identity.proxy = await executor.browserProxy(run, identity);
      const started = signal();
      const resume = signal();
      const finished = signal();
      const save = executor.evidence.bind(executor);
      executor.evidence = async (...args) => {
        started.resolve();
        await resume.promise;
        const saved = await save(...args);
        finished.resolve();
        return saved;
      };
      const update = request(identity.proxy.server, {
        method: "POST",
        path: origin + "/save",
      });
      update.on("error", () => {});
      update.end("saved");
      await started.promise;
      store.update("run", run.id, { state: "cleaning" });
      if (close) await executor.closeRun(run.id);
      else await new Promise((resolve) => setTimeout(resolve, 650));
      resume.resolve();
      await finished.promise;
      await new Promise((resolve) => setTimeout(resolve, 100));
      if (!close) {
        await executor.closeRun(run.id);
        assert(
          store
            .forRun("event", run.id)
            .some((event) =>
              event.message.includes(
                `Browser request blocked: POST ${origin}/save`,
              ),
            ),
        );
      }
      assert.deepEqual(received, []);
    },
  );
