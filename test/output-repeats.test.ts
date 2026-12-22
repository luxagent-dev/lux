// Results from the packaged browser server, as an agent reads them.
//
// Failures: a result repeats the run and session on every call; one open tab
// repeats the page address; a second tab, or its closing, goes unseen; an HTTP
// result loses its address, status or a header; the evidence ID or time is
// missing; saved evidence or read_evidence loses a field.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Store } from "./sqlite-store.ts";
import { Runner } from "../src/runner.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";

test(
  "results say each fact once and saved evidence stays complete",
  { timeout: 60000 },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "lux-output-repeats-"));
    const store = new Store(directory);
    const runner = new Runner(store);
    const server = createServer((_req, res) =>
      res
        .writeHead(200, {
          "content-type": "text/html",
          "x-frame-options": "DENY",
        })
        .end(
          '<h1>Editor</h1><a id="open" href="/help" target="_blank">Help</a>',
        ),
    );
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const address = server.address();
    assert(address && typeof address === "object");
    const origin = `http://127.0.0.1:${address.port}`;
    const project = store.insert(
      "project",
      projectSchema.parse({ origin, allowLocal: true }),
    );
    const agent = store.insert(
      "agent",
      agentSchema.parse({ projectId: project.id, maxCostCents: 100 }),
    );
    const run = await runner.startRun(agent.id);
    store.update("run", run.id, { state: "running" });
    const client = new Client({ name: "output-repeats-e2e", version: "1" });
    const sizes: { call: string; shown: number; saved: number }[] = [];
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: args });
      assert(!result.isError, JSON.stringify(result));
      const text = (result.content as { text: string }[])[0]!.text;
      const output = JSON.parse(text);
      if (name !== "read_evidence") {
        const saved = store.get("evidence", output.id);
        assert.equal(output.createdAt, saved.createdAt);
        assert.equal(output.kind, saved.kind);
        for (const key of ["runId", "contextId", "phase"] as const) {
          assert.equal(output[key], undefined, `${key} is repeated`);
          assert(saved[key], `${key} is saved`);
        }
        sizes.push({
          call: [name, args.action].filter(Boolean).join(" "),
          shown: text.length,
          saved: JSON.stringify(saved).length,
        });
      }
      return output;
    };
    try {
      await client.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: [resolve("dist/native-browser.cjs")],
          env: {
            PATH: process.env.PATH!,
            HOME: process.env.HOME!,
            LUX_BROWSER_RUN_ID: run.id,
            LUX_LOCAL_RUN_DIRECTORY: directory,
            LUX_BROWSER_OUTPUT_DIR: join(directory, "outputs"),
          },
        }),
      );
      const opened = await call("browser", { action: "navigate", url: origin });
      assert.equal(opened.observation.url, `${origin}/`);
      assert.equal(opened.observation.tabs, undefined, "One tab is the page");

      await call("browser", { action: "click", selector: "#open" });
      const two = await call("browser", { action: "inspect" });
      assert.deepEqual(
        two.observation.tabs.map((tab: { url: string }) => tab.url),
        [`${origin}/`, `${origin}/help`],
      );
      const one = await call("browser", { action: "close_tab" });
      assert.equal(one.observation.url, `${origin}/`);
      assert.equal(one.observation.tabs, undefined);

      const url = `${origin}/api?from=1`;
      const http = await call("http_request", { method: "GET", url });
      assert.equal(http.observation.url, url);
      assert.equal(http.observation.status, 200);
      assert.equal(http.action.url, undefined, "The address is printed once");
      assert.equal(http.action.method, "GET");
      const saved = store.get("evidence", http.id);
      assert.equal(saved.action.url, url);
      assert.deepEqual(http.observation.headers, saved.observation.headers);
      assert.equal(http.observation.headers["x-frame-options"], "DENY");

      const read = await call("read_evidence", { evidenceId: opened.id });
      assert.equal(read.runId, run.id);
      assert.equal(read.observation.tabs.length, 1);
      await mkdir("test-results", { recursive: true });
      await writeFile(
        "test-results/output-repeats.json",
        JSON.stringify(
          {
            command:
              "node scripts/build-native-browser.mjs && node --test test/output-repeats.test.ts",
            characters: sizes,
          },
          null,
          2,
        ) + "\n",
      );
    } finally {
      await client.close();
      await runner.close();
      store.close();
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
      await rm(directory, { recursive: true, force: true });
    }
  },
);
