// The packaged browser server and a real page that keeps its state in the
// address, like many editors and dashboards do.
//
// Failures: every click repeats the whole control list; a changed, added or
// removed control is missing, so the agent acts on a stale page; the changes
// cannot be combined into the full list; saved evidence is shortened; an
// explicit inspect or a new page shows only part of the list.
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
import { compactBrowserEvidence } from "../src/browser-observation.ts";

type Table = { columns: string[]; rows: unknown[][] };
type Rows = Map<string, Record<string, unknown>>;
// A full table leaves out columns that say nothing, so these mean "not listed".
const says = (key: string, value: unknown) =>
  value !== null &&
  !(key === "id" && value === "") &&
  !(["focused", "disabled"].includes(key) && value === false);
const rows = (table: Table): Rows =>
  new Map(
    table.rows.map((row) => {
      const control = Object.fromEntries(
        table.columns
          .map((key, index) => [key, row[index]] as const)
          .filter(([key, value]) => says(key, value)),
      );
      return [String(control.selector), control];
    }),
  );

test(
  "a browser action shows only the controls it changed",
  { timeout: 60000 },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "lux-changed-controls-"));
    const store = new Store(directory);
    const runner = new Runner(store);
    const server = createServer((_request, response) =>
      response.writeHead(200, { "content-type": "text/html" }).end(`
        <h1>Palette</h1>
        ${Array.from({ length: 80 }, (_, i) => `<a id="link-${i}" href="/page-${i}">Page ${i}</a>`).join("")}
        <button id="shuffle" onclick="history.replaceState(0,'','?state='+(++n));undo.disabled=false">Shuffle</button>
        <button id="undo" disabled>Undo</button>
        <button id="add" onclick="this.insertAdjacentHTML('afterend','<button id=saved>Saved</button>')">Save</button>
        <button id="clear" onclick="document.querySelector('#saved').remove()">Clear</button>
        <script>let n=0;const undo=document.querySelector('#undo')</script>`),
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
    const client = new Client({ name: "changed-controls-e2e", version: "1" });
    // What an agent knows from the outputs alone.
    let known: Rows = new Map();
    const sizes: { step: string; shown: number; complete: number }[] = [];
    const act = async (action: string, args: object = {}) => {
      const result = await client.callTool({
        name: "browser",
        arguments: { action, ...args },
      });
      assert(!result.isError, JSON.stringify(result));
      const text = (result.content as { text: string }[])[0]!.text;
      const { id, observation } = JSON.parse(text);
      const saved = store.get("evidence", id);
      if (observation.controlChanges) {
        for (const selector of observation.controlChanges.removed)
          known.delete(selector);
        for (const [selector, control] of rows(observation.controlChanges))
          known.set(selector, control);
      } else if (observation.controls) known = rows(observation.controls);
      const complete = compactBrowserEvidence(saved);
      assert.deepEqual(
        Object.fromEntries(known),
        Object.fromEntries(rows(complete.observation.controls!)),
        `${action} leaves the agent with the real page`,
      );
      sizes.push({
        step: [action, ...Object.values(args)].join(" "),
        shown: text.length,
        complete: JSON.stringify(complete).length,
      });
      return observation;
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
      const opened = await act("navigate", { url: origin });
      assert.equal(opened.controls.rows.length, 84);

      const shuffled = await act("click", { selector: "#shuffle" });
      assert.match(shuffled.url, /state=1/);
      assert.equal(shuffled.controls, undefined);
      assert(rows(shuffled.controlChanges).has("#undo"));
      assert(shuffled.controlChanges.rows.length <= 3);
      const again = await act("click", { selector: "#shuffle" });
      assert.match(again.url, /state=2/);
      assert.equal(again.controls, undefined);

      const added = await act("click", { selector: "#add" });
      assert(rows(added.controlChanges).has("#saved"));
      const cleared = await act("click", { selector: "#clear" });
      assert.deepEqual(cleared.controlChanges.removed, ["#saved"]);

      const inspected = await act("inspect");
      assert.equal(inspected.controls.rows.length, 84);
      const opened2 = await act("click", { selector: "#link-1" });
      assert.match(opened2.url, /page-1/);
      assert.equal(opened2.controls.rows.length, 84, "A new page is complete");

      const click = sizes[1]!;
      assert(click.shown < click.complete * 0.2, JSON.stringify(click));
      await mkdir("test-results", { recursive: true });
      await writeFile(
        "test-results/changed-controls.json",
        JSON.stringify(
          {
            command:
              "node scripts/build-native-browser.mjs && node --test test/changed-controls.test.ts",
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
