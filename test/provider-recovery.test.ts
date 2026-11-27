// Failure cases: a trace deadline stops a run, saved cursors skip data, storage
// errors disappear, a failed request repeats, credentials leak, or a failed
// worker stays active and continues to incur costs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Store } from "./sqlite-store.ts";
import { Runner } from "../src/runner.ts";
import { AgentsAPI } from "../src/provider.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { captureSessionTrace } from "../src/traces.ts";

// Failure cases: temporary reads end testing, retries create paid sessions,
// quota errors repeat, or an unavailable provider causes an unlimited loop.
test(
  "provider HTTP reads recover within a fixed retry count; writes run once",
  { timeout: 15000 },
  async () => {
    const calls: Record<string, number> = {};
    const server = createServer((req, res) => {
      const key = `${req.method} ${req.url}`;
      calls[key] = (calls[key] || 0) + 1;
      res.setHeader("content-type", "application/json");
      if (req.url?.endsWith("/recover") && calls[key] === 3) {
        res.end(
          JSON.stringify({
            id: "recover",
            status: "idle",
            required_actions: [],
          }),
        );
        return;
      }
      res.statusCode = req.url?.endsWith("/quota") ? 429 : 500;
      res.end(
        JSON.stringify({
          error: {
            message: "Test provider failure",
            type: "server_error",
            code:
              res.statusCode === 429 ? "insufficient_quota" : "server_error",
          },
        }),
      );
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const address = server.address();
    assert(address && typeof address === "object");
    const api = new AgentsAPI("test-only");
    api.client = api.client.withOptions({
      baseURL: `http://127.0.0.1:${address.port}`,
    });
    try {
      assert.equal((await api.retrieve("recover")).id, "recover");
      await assert.rejects(api.retrieve("unavailable"));
      await assert.rejects(api.retrieve("quota"));
      await assert.rejects(api.create("Test", [], "Test", "test-run"));
      assert.equal(calls["GET /agents/sessions/recover"], 3);
      assert.equal(calls["GET /agents/sessions/unavailable"], 3);
      assert.equal(calls["GET /agents/sessions/quota"], 1);
      assert.equal(calls["POST /agents/sessions"], 1);
      await writeFile(
        join(tmpdir(), "lux-provider-read-retries.json"),
        JSON.stringify({ passed: true, calls }) + "\n",
      );
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  },
);

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "lux-provider-recovery-"));
  const store = new Store(directory);
  const api = new AgentsAPI("test-only");
  const runner = new Runner(store, api);
  const project = store.insert(
    "project",
    projectSchema.parse({ origin: "https://example.test" }),
  );
  const agent = store.insert(
    "agent",
    agentSchema.parse({
      mode: "first",
      projectId: project.id,
      task: "Find a bug",
    }),
  );
  const run = await runner.startRun(agent.id);
  return { directory, store, api, runner, run };
}

test(
  "real provider trace deadlines resume from saved cursors without losing data",
  { timeout: 25000 },
  async () => {
    const f = await fixture();
    const item = (id: string) => ({
      id,
      turn_id: "turn-1",
      type: "message",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text: "private-login-value" }],
    });
    let stall: "items" | "turns" | undefined = "items";
    const cursors: (string | null)[] = [];
    const server = createServer((req, res) => {
      const url = new URL(req.url!, "http://fixture.test");
      res.setHeader("content-type", "application/json");
      if (url.pathname.endsWith("/items")) {
        const after = url.searchParams.get("after");
        cursors.push(after);
        if (stall === "items" && after) return;
        const data = after ? [] : [item("item-1")];
        res.end(JSON.stringify({ data, has_more: !after }));
      } else {
        assert(url.pathname.endsWith("/turns"));
        if (stall === "turns") return;
        res.end(
          JSON.stringify({
            data: [
              {
                id: "turn-1",
                created_at: 1,
                started_at: 1,
                completed_at: 2,
                status: "completed",
              },
            ],
            has_more: false,
          }),
        );
      }
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const address = server.address();
    assert(address && typeof address === "object");
    f.api.client = f.api.client.withOptions({
      baseURL: `http://127.0.0.1:${address.port}`,
    });
    const session = {
      id: "session-1",
      status: "idle",
      created_at: 1,
    } as Awaited<ReturnType<AgentsAPI["retrieve"]>>;
    try {
      assert.equal(
        await captureSessionTrace(f.store, f.run, f.api, session, [
          "private-login-value",
        ]),
        false,
      );
      assert.equal(
        f.store.traceCursor(f.run.id, session.id).itemAfter,
        "item-1",
      );
      stall = "turns";
      assert.equal(
        await captureSessionTrace(f.store, f.run, f.api, session),
        false,
      );
      stall = undefined;
      assert.equal(
        await captureSessionTrace(f.store, f.run, f.api, session),
        true,
      );
      assert.deepEqual(cursors, [null, "item-1", "item-1", "item-1"]);
      const evidence = f.store.forRun("evidence", f.run.id);
      assert.equal(
        evidence.filter((row) => row.trace?.itemId === "item-1").length,
        1,
      );
      assert(
        evidence.some(
          (row) =>
            row.trace?.type === "turn" && row.trace.status === "completed",
        ),
      );
      assert(!JSON.stringify(evidence).includes("private-login-value"));
      // A storage failure must still stop capture. Only a bounded provider read can yield.
      const insert = f.store.insert.bind(f.store);
      f.store.insert = () => {
        throw new Error("trace-storage-failed");
      };
      await assert.rejects(
        captureSessionTrace(f.store, f.run, f.api, {
          ...session,
          status: "failed",
        }),
        /trace-storage-failed/,
      );
      f.store.insert = insert;
      await writeFile(
        join(tmpdir(), "lux-provider-trace-recovery.json"),
        JSON.stringify({
          passed: true,
          cursors,
          itemCopies: 1,
          credentialsRedacted: true,
          storageFailurePreserved: true,
        }) + "\n",
      );
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await f.runner.close();
      f.store.close();
      await rm(f.directory, { recursive: true, force: true });
    }
  },
);

test(
  "a real worker saves the failed request and exits without repeating it",
  { timeout: 60000 },
  async () => {
    const f = await fixture();
    let failures = 0;
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const { method, args } = JSON.parse(Buffer.concat(chunks).toString());
      const operation = req.url!.split("/").at(-1);
      let value: unknown = null;
      if (operation === "bootstrap")
        value = {
          run: f.store.get("run", f.run.id),
          credentials: {},
          login: { username: "private-user", password: "private-login-value" },
        };
      else if (operation === "store")
        value = await (
          f.store as unknown as Record<
            string,
            (...values: unknown[]) => unknown
          >
        )[method]!(...args);
      else if (operation === "provider") {
        if (method === "create")
          value = {
            id: "session-1",
            agent: { model: f.run.model },
            status: "running",
            required_actions: [],
          };
        else {
          assert.equal(method, "retrieve");
          failures++;
          res.writeHead(502, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              error: "Provider read timed out for private-login-value.",
            }),
          );
          return;
        }
      } else if (operation === "logs") {
        assert.equal(method, "batch");
        assert(args[0].every((event: any) => event.runId === f.run.id));
        assert(!JSON.stringify(args[0]).includes("private-login-value"));
        value = {
          received: args[0].length,
          accepted: args[0].length,
          dropped: 0,
        };
      } else assert.equal(operation, "heartbeat");
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ value: value ?? null }));
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const address = server.address();
    assert(address && typeof address === "object");
    const child = spawn(
      process.execPath,
      [fileURLToPath(new URL("../src/worker.ts", import.meta.url))],
      {
        env: {
          NODE_ENV: "test",
          PATH: process.env.PATH,
          APP_ORIGIN: `http://127.0.0.1:${address.port}`,
          LUX_RUN_ID: f.run.id,
          LUX_RUN_TOKEN: "test-only",
          LUX_EXPIRES_AT: String(Date.now() + 180000),
          LUX_TEST_TRANSPORT: "1",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += chunk;
    });
    child.stderr.on("data", (chunk) => {
      output += chunk;
    });
    // Allow cold Node/SDK startup on the emulated CI runner. The worker must
    // still exit itself after exactly one failed provider request.
    const timeout = setTimeout(() => child.kill("SIGKILL"), 45000);
    try {
      const code = await new Promise<number | null>((resolve) =>
        child.once("exit", resolve),
      );
      const run = f.store.get("run", f.run.id);
      assert.equal(code, 1, output);
      assert.equal(run.state, "blocked");
      assert.match(run.error!, /provider\.retrieve.*502/);
      assert(!JSON.stringify(run).includes("private-login-value"));
      assert(!output.includes("private-login-value"));
      assert.equal(failures, 1);
      await writeFile(
        join(tmpdir(), "lux-provider-worker-recovery.json"),
        JSON.stringify({
          passed: true,
          exitCode: code,
          state: run.state,
          error: run.error,
          failedRequests: failures,
          credentialsRedacted: true,
        }) + "\n",
      );
    } finally {
      clearTimeout(timeout);
      child.kill("SIGKILL");
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await f.runner.close();
      f.store.close();
      await rm(f.directory, { recursive: true, force: true });
    }
  },
);
