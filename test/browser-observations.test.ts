// Failures: compact output loses selectors, states that say something or select options;
// shell JSON wrappers inflate text; saved evidence changes; cross-run reads leak;
// masking, screenshots, scoped inspection, dialogs or validation stop working.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Store } from "./sqlite-store.ts";
import { Runner } from "../src/runner.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import {
  compactBrowserEvidence,
  shellToolText,
} from "../src/browser-observation.ts";
import { modelToolResult } from "../src/finding-report.ts";

function expand(table: { columns: string[]; rows: unknown[][] }) {
  return table.rows.map((row) =>
    Object.fromEntries(table.columns.map((key, index) => [key, row[index]])),
  );
}
test("compact browser tables retain every control attribute that says something", () => {
  const controls = Array.from({ length: 100 }, (_, index) => ({
    selector: `#control-${index}`,
    tag: "select",
    id: `control-${index}`,
    focused: false,
    name: null,
    type: null,
    role: null,
    label: "Choice",
    href: "",
    selected: "false",
    disabled: false,
    text: "",
    options: [
      { label: "Choose", value: "" },
      { label: "Other", value: "other" },
    ],
  }));
  const record = {
    id: randomUUID(),
    kind: "browser",
    action: { action: "inspect" },
    observation: {
      body: "Visible error",
      bodyTruncated: true,
      controls,
      dialog: { type: "alert", message: "Attention" },
    },
  };
  const before = JSON.stringify(record);
  const compact = compactBrowserEvidence(record);
  assert.deepEqual(
    expand(compact.observation.controls!),
    controls.map(
      ({ focused: _f, disabled: _d, name: _n, type: _t, role: _r, ...says }) =>
        says,
    ),
  );
  const [firstControl, ...others] = controls;
  const mixed = compactBrowserEvidence({
    observation: {
      controls: [
        { ...firstControl!, disabled: true, focused: true },
        ...others,
      ],
    },
  });
  assert.deepEqual(
    expand(mixed.observation.controls!).map((c) => [c.disabled, c.focused]),
    controls.map((_, index) => [index === 0, index === 0]),
  );
  assert.equal(compact.observation.body, "Visible error");
  assert.deepEqual(compact.observation.dialog, record.observation.dialog);
  assert.equal(compact.observation.bodyTruncated, true);
  assert.equal(JSON.stringify(record), before);
  assert(JSON.stringify(compact).length < before.length * 0.65);
  assert.deepEqual(
    JSON.parse(modelToolResult(record).output).observation.controls,
    compact.observation.controls,
  );
  const message = '{"body":"line one\\nline two","selector":"#field"}';
  assert.equal(
    shellToolText({ content: [{ type: "text", text: message }] }),
    message,
  );
  assert.match(
    shellToolText({
      isError: true,
      content: [{ type: "text", text: "Denied" }],
    }),
    /^Error: Denied/,
  );
});

test(
  "native browser compact observations preserve real interactions and full evidence",
  { timeout: 60000 },
  async () => {
    const directory = await mkdtemp(
      join(tmpdir(), "lux-browser-observations-"),
    );
    const store = new Store(directory);
    const runner = new Runner(store);
    const rows = Array.from(
      { length: 600 },
      (_, i) =>
        `<tr><td>Food ${i}</td><td>${i * 7.31}</td><td>1.${i}</td></tr>`,
    ).join("");
    const server = createServer((req, res) =>
      req.url === "/table"
        ? res
            .writeHead(200, { "content-type": "text/html" })
            .end(
              `<h1>Foods</h1><p id="total">600 foods</p><table>${rows}</table>`,
            )
        : res.writeHead(200, { "content-type": "text/html" }).end(`
    <h1>Observation fixture</h1>
    ${Array.from({ length: 120 }, (_, i) => `<a id="link-${i}" href="/page-${i}">Documentation page ${i}</a>`).join("")}
    <section id="form"><label>Search<input id="search"></label><button id="submit" onclick="document.querySelector('#result').textContent='Unexpected validation error'">Search</button><p id="result"></p></section>
    <input type="password" value="private-password">
    <a id="foods" href="/table">Foods</a>
    <button id="dialog" onclick="alert('Unexpected dialog')">Open dialog</button>`),
    );
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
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
        maxActions: 100,
      }),
    );
    const queued = await runner.startRun(agent.id);
    store.update("run", queued.id, { state: "running" });
    const foreign = store.insert("evidence", {
      runId: randomUUID(),
      kind: "browser",
      contextId: randomUUID(),
      phase: "explore",
      action: {},
      observation: { body: "Foreign evidence" },
    });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [resolve("dist/native-browser.cjs")],
      env: {
        PATH: process.env.PATH!,
        HOME: process.env.HOME!,
        ...(process.env.PLAYWRIGHT_BROWSERS_PATH
          ? { PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH }
          : {}),
        LUX_BROWSER_RUN_ID: queued.id,
        LUX_LOCAL_RUN_DIRECTORY: directory,
        LUX_BROWSER_OUTPUT_DIR: join(directory, "outputs"),
      },
    });
    const client = new Client({
      name: "browser-observation-e2e",
      version: "1",
    });
    const call = async (args: Record<string, unknown>) => {
      const result = await client.callTool({
        name: "browser",
        arguments: args,
      });
      assert(!result.isError, JSON.stringify(result));
      const text = (result.content as { type: string; text?: string }[]).find(
        (c) => c.type === "text",
      )!.text!;
      assert(!text.includes("private-password"));
      return { result, text, evidence: JSON.parse(text) };
    };
    try {
      await client.connect(transport);
      const tools = (await client.listTools()).tools;
      assert(tools.some((t) => t.name === "read_evidence"));
      assert.match(
        tools.find((t) => t.name === "browser")!.description!,
        /fill.*complete|complete.*fill/i,
      );
      const page = await call({ action: "navigate", url: origin });
      assert(Array.isArray(page.evidence.observation.controls.columns));
      const saved = store.get("evidence", page.evidence.id);
      assert.equal(page.evidence.observation.controlRange.total, 125);
      assert.equal(page.evidence.observation.controlRange.nextOffset, 100);
      const remainder = await call({ action: "inspect", controlOffset: 100 });
      assert.equal(remainder.evidence.observation.controlRange.offset, 100);
      assert.equal(remainder.evidence.observation.controlRange.returned, 25);
      assert.equal(
        remainder.evidence.observation.controlRange.nextOffset,
        null,
      );
      assert(
        expand(remainder.evidence.observation.controls).some(
          (row) => row.selector === "#search",
        ),
      );
      for (const control of saved.observation.controls as Record<
        string,
        unknown
      >[]) {
        const presented = expand(page.evidence.observation.controls).find(
          (row) => row.selector === control.selector,
        )!;
        for (const [key, value] of Object.entries(control))
          // A column that says nothing for every control is left out.
          assert.deepEqual(
            presented[key] ??
              { id: "", focused: false, disabled: false }[key] ??
              null,
            value,
            key,
          );
      }
      const read = await client.callTool({
        name: "read_evidence",
        arguments: { evidenceId: saved.id },
      });
      const full = JSON.parse((read.content as { text: string }[])[0]!.text);
      assert.deepEqual(full.observation.controls, saved.observation.controls);
      assert.equal(
        (
          await client.callTool({
            name: "read_evidence",
            arguments: { evidenceId: foreign.id },
          })
        ).isError,
        true,
      );
      await call({ action: "fill", selector: "#search", value: "webhook" });
      const unchanged = await call({ action: "press", key: "End" });
      assert.equal(unchanged.evidence.observation.body, undefined);
      assert.equal(unchanged.evidence.observation.controls, undefined);
      assert(unchanged.evidence.observation.unchanged.body);
      const originalUnchanged = store.get("evidence", unchanged.evidence.id);
      const repeatedFullChars = JSON.stringify(
        compactBrowserEvidence(originalUnchanged),
      ).length;
      assert(unchanged.text.length < repeatedFullChars * 0.2);
      const completeUnchanged = await client.callTool({
        name: "read_evidence",
        arguments: { evidenceId: unchanged.evidence.id },
      });
      const completeText = (completeUnchanged.content as { text: string }[])[0]!
        .text;
      assert.deepEqual(
        JSON.parse(completeText).observation.controls,
        originalUnchanged.observation.controls,
      );
      const repeated = await call({ action: "inspect" });
      assert(repeated.evidence.observation.unchanged.body);
      assert.equal(repeated.evidence.observation.controls, undefined);
      const explicit = await call({ action: "inspect" });
      assert(explicit.evidence.observation.body);
      assert(explicit.evidence.observation.controls);
      assert.equal(explicit.evidence.observation.unchanged, undefined);
      await call({ action: "click", selector: "#submit" });
      const inspected = await call({ action: "inspect", selector: "#form" });
      assert.match(
        inspected.evidence.observation.body,
        /Unexpected validation error/,
      );
      assert(expand(inspected.evidence.observation.controls).length < 5);
      const resized = await call({ action: "resize", width: 800, height: 600 });
      assert(resized.evidence.observation.body);
      const screenshot = await call({ action: "screenshot" });
      assert(
        (screenshot.result.content as { type: string }[]).some(
          (c) => c.type === "image",
        ),
      );
      // A long table must not fill the agent's context, and nothing is lost.
      await call({ action: "navigate", url: origin });
      const table = await call({ action: "click", selector: "#foods" });
      const { observation } = table.evidence;
      assert.equal(observation.body.length, 6000);
      assert.equal(observation.bodyTruncated, true);
      const savedBody = String(
        store.get("evidence", table.evidence.id).observation.body,
      );
      assert(savedBody.length > 10000);
      assert.equal(observation.bodyCharacters, savedBody.length);
      assert.equal(await readFile(observation.bodyFile, "utf8"), savedBody);
      const part = await call({ action: "inspect", selector: "#total" });
      assert.equal(part.evidence.observation.body, "600 foods");
      assert.equal(part.evidence.observation.bodyFile, undefined);
      await call({ action: "navigate", url: origin });
      const dialog = await call({ action: "click", selector: "#dialog" });
      assert.match(JSON.stringify(dialog.evidence), /Unexpected dialog/);
      await call({ action: "dismiss_dialog" });
      const originalChars = JSON.stringify(saved).length;
      assert(page.text.length < originalChars * 0.75);
      await mkdir("test-results", { recursive: true });
      await writeFile(
        "test-results/browser-observations.json",
        JSON.stringify(
          {
            command:
              "node scripts/build-native-browser.mjs && node --test test/browser-observations.test.ts",
            modelCalls: 0,
            originalChars,
            compactChars: page.text.length,
            repeatedFullChars,
            unchangedChars: unchanged.text.length,
            paginationPreserved: true,
            controlsPreserved: (saved.observation.controls as unknown[]).length,
            validationPreserved: true,
            dialogPreserved: true,
            screenshotPreserved: true,
            foreignEvidenceDenied: true,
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
      await new Promise<void>((r) => server.close(() => r()));
      await rm(directory, { recursive: true, force: true });
    }
  },
);
