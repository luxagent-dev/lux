// Results from the packaged browser server, as an agent reads them.
//
// Failures: a result repeats the run and session on every call; one open tab
// repeats the page address; a second tab, or its closing, goes unseen; an HTTP
// result loses its address, status or a header; the evidence ID or time is
// missing; saved evidence or read_evidence loses a field; links that carry the
// same long page state repeat it; a link loses its path, a different or short
// query, or says it matches a control that the same result does not show; a
// result says that nothing was cut, blocked or left out; cut text, a blocked
// request, a longer control list or a new window size goes unseen.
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
    // A design editor that keeps the design in every link.
    const state = (letter: string) => `?state=${letter.repeat(300)}&v=2`;
    const designs = `<h1>Designs</h1>
      <a id="first" href="/a${state("x")}">A</a>
      <a id="second" href="/b${state("x")}">B</a>
      <a id="other" href="/c${state("y")}">C</a>
      <a id="short" href="/d?page=2">D</a><a id="short2" href="/e?page=2">E</a>
      <button id="change" onclick="for (const a of document.querySelectorAll('#second,#other')) a.setAttribute('href', a.getAttribute('href').split('?')[0] + '${state("z")}')">Change</button>`;
    const long = `<p>${"word ".repeat(3000)}</p>${"<button>Go</button>".repeat(120)}
      <img src="https://outside.example/pixel.png">`;
    const server = createServer((req, res) =>
      res
        .writeHead(200, {
          "content-type": "text/html",
          "x-frame-options": "DENY",
        })
        .end(
          req.url === "/designs"
            ? designs
            : req.url === "/long"
              ? long
              : '<h1>Editor</h1><a id="open" href="/help" target="_blank">Help</a>',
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
      agentSchema.parse({
        projectId: project.id,
        maxCostCents: 100,
        strictBrowserScope: true,
      }),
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
            ...(process.env.PLAYWRIGHT_BROWSERS_PATH
              ? {
                  PLAYWRIGHT_BROWSERS_PATH:
                    process.env.PLAYWRIGHT_BROWSERS_PATH,
                }
              : {}),
            LUX_BROWSER_RUN_ID: run.id,
            LUX_LOCAL_RUN_DIRECTORY: directory,
            LUX_BROWSER_OUTPUT_DIR: join(directory, "outputs"),
          },
        }),
      );
      const opened = await call("browser", { action: "navigate", url: origin });
      assert.equal(opened.observation.url, `${origin}/`);
      assert.equal(opened.observation.tabs, undefined, "One tab is the page");
      const ordinary = ["bodyTruncated", "blocked", "controlRange"];
      for (const key of ordinary) {
        assert.equal(opened.observation[key], undefined, `${key} is ordinary`);
        assert(key in store.get("evidence", opened.id).observation);
      }
      assert(opened.observation.viewport.width);
      const stayed = await call("browser", { action: "press", key: "End" });
      assert.equal(stayed.observation.viewport, undefined);
      const resized = await call("browser", {
        action: "resize",
        width: 390,
        height: 844,
      });
      assert.deepEqual(resized.observation.viewport, {
        width: 390,
        height: 844,
      });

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

      const long = await call("browser", {
        action: "navigate",
        url: `${origin}/long`,
      });
      assert.equal(long.observation.bodyTruncated, true);
      assert.equal(long.observation.controlRange.total, 120);
      assert.equal(long.observation.controlRange.nextOffset, 100);
      assert.match(long.observation.blocked.join(), /Outside scope/);

      const links = (table: { columns: string[]; rows: unknown[][] }) =>
        Object.fromEntries(
          table.rows
            .map((row) => [
              row[table.columns.indexOf("selector")],
              row[table.columns.indexOf("href")],
            ])
            .filter(([, href]) => href),
        );
      const list = await call("browser", {
        action: "navigate",
        url: `${origin}/designs`,
      });
      assert.deepEqual(links(list.observation.controls), {
        "#first": `/a${state("x")}`,
        "#second": "/b?(same as #first)",
        "#other": `/c${state("y")}`,
        "#short": "/d?page=2",
        "#short2": "/e?page=2",
      });
      const changed = await call("browser", {
        action: "click",
        selector: "#change",
      });
      assert.deepEqual(links(changed.observation.controlChanges), {
        "#second": `/b${state("z")}`,
        "#other": "/c?(same as #second)",
      });
      const allLinks = await call("read_evidence", { evidenceId: list.id });
      assert.equal(
        allLinks.observation.controls.find(
          (control: { selector: string }) => control.selector === "#second",
        ).href,
        `/b${state("x")}`,
      );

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
