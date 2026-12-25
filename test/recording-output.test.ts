// The packaged browser server, real Chromium and a local page.
//
// Failures: saving a recording returns the whole video as text, which can use
// up a run's budget before its report; the saved evidence loses the video; the
// agent does not get the evidence ids it must cite; reading that evidence again
// returns the video as text.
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
  "saving a recording gives the agent its ids, not the video",
  { timeout: 60000 },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "lux-recording-output-"));
    const store = new Store(directory);
    const runner = new Runner(store);
    const server = createServer((_request, response) =>
      response
        .writeHead(200, { "content-type": "text/html" })
        .end(
          '<h1>Recorded page</h1><button id="next" onclick="document.body.style.background=`hsl(${Math.random()*360} 80% 60%)`">Next</button>',
        ),
    );
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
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
    const client = new Client({ name: "recording-output-e2e", version: "1" });
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: args });
      assert(!result.isError, JSON.stringify(result).slice(0, 500));
      return (result.content as { text?: string }[])[0]!.text!;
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
      await call("browser", { action: "navigate", url: origin });
      await call("browser", { action: "start_recording" });
      for (let step = 0; step < 5; step++)
        await call("browser", { action: "click", selector: "#next" });
      const text = await call("browser", { action: "save_recording" });
      const shown = JSON.parse(text);
      const saved = store.get("evidence", shown.id);
      const video = saved.observation.recording!.data;
      assert(video.length > 5000, "The video is saved");
      assert(text.length < 2000, `${text.length} characters`);
      assert(!text.includes(video.slice(0, 100)));
      assert.equal(
        shown.observation.screenshotEvidenceId,
        saved.observation.screenshotEvidenceId,
      );
      assert.equal(
        shown.observation.recording.bytes,
        Buffer.from(video, "base64").length,
      );
      const read = await call("read_evidence", { evidenceId: shown.id });
      assert(read.length < 2000, `${read.length} characters`);
      await mkdir("test-results", { recursive: true });
      await writeFile(
        "test-results/recording-output.json",
        JSON.stringify({
          command:
            "node scripts/build-native-browser.mjs && node --test test/recording-output.test.ts",
          videoCharacters: video.length,
          shownCharacters: text.length,
        }) + "\n",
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
