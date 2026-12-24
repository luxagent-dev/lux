// The packaged browser server, a real executor and a local API.
//
// Failures: one long response fills the agent's context and spends its budget;
// a shortened response cannot be parsed or searched; the full text loses its
// end; a secret in the response reaches the file; the saved evidence shrinks;
// a short response needs a second step to read; another run's files are read;
// hiding secrets makes a long response longer than Lux accepts, so the whole
// response is refused.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import {
  mkdtemp,
  mkdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Store } from "./sqlite-store.ts";
import { Runner } from "../src/runner.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";

test(
  "a long HTTP response is shortened for the agent and kept in a file",
  { timeout: 60000 },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "lux-http-responses-"));
    const store = new Store(directory);
    const runner = new Runner(store);
    const models = Array.from({ length: 900 }, (_, index) => ({
      model: `provider/model-${index}`,
      released: "2026-07-22",
      note: index === 899 ? "secret-target-password" : "public",
    }));
    const server = createServer((request, response) =>
      response
        .writeHead(200, { "content-type": "application/json" })
        .end(
          JSON.stringify(
            request.url === "/short"
              ? { ok: true }
              : request.url === "/callbacks"
                ? { data: Array.from({ length: 4000 }, () => "/back?code=1") }
                : { data: models },
          ),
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
    const client = new Client({ name: "http-responses-e2e", version: "1" });
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: args });
      assert(!result.isError, JSON.stringify(result));
      const text = (result.content as { text: string }[])[0]!.text;
      return { text, evidence: JSON.parse(text) };
    };
    let bodyFile = "";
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
            LUX_TEST_USERNAME: "fixture",
            LUX_TEST_PASSWORD: "secret-target-password",
          },
        }),
      );
      const tool = (await client.listTools()).tools.find(
        ({ name }) => name === "http_request",
      )!;
      assert.match(tool.description!, /bodyFile/);

      const long = await call("http_request", {
        url: "/models",
        method: "GET",
      });
      assert(long.text.length < 8000, `${long.text.length} characters`);
      assert.match(long.evidence.observation.body, /provider\/model-0/);
      bodyFile = long.evidence.observation.bodyFile;
      const full = await readFile(bodyFile, "utf8");
      assert.equal(long.evidence.observation.bodyCharacters, full.length);
      const parsed = JSON.parse(full);
      assert.equal(parsed.data.length, models.length);
      assert(!full.includes("secret-target-password"));
      assert.equal((await stat(bodyFile)).mode & 0o077, 0);

      const saved = store.get("evidence", long.evidence.id);
      assert.equal(String(saved.observation.body).length, 30000);
      assert.equal(saved.observation.bodyFile, undefined);
      const read = await call("read_evidence", { evidenceId: saved.id });
      assert.equal(read.evidence.observation.body, saved.observation.body);

      const hidden = await call("http_request", {
        url: "/callbacks",
        method: "GET",
      });
      const kept = store.get("evidence", hidden.evidence.id).observation;
      assert.equal(String(kept.body).length, 30000);
      assert(!String(kept.body).includes("code=1"));
      assert.equal(kept.bodyTruncated, true);

      const short = await call("http_request", {
        url: "/short",
        method: "GET",
      });
      assert.equal(short.evidence.observation.body, '{"ok":true}');
      // Scripts can use every response without copying it or asking again.
      assert.equal(
        await readFile(short.evidence.observation.bodyFile, "utf8"),
        '{"ok":true}',
      );

      await mkdir("test-results", { recursive: true });
      await writeFile(
        "test-results/http-responses.json",
        JSON.stringify({
          command:
            "node scripts/build-native-browser.mjs && node --test test/http-responses.test.ts",
          responseCharacters: full.length,
          shownCharacters: long.text.length,
          savedCharacters: String(saved.observation.body).length,
        }) + "\n",
      );
    } finally {
      await client.close();
      await runner.close();
      store.close();
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
      if (bodyFile) await rm(bodyFile, { force: true });
      await rm(directory, { recursive: true, force: true });
    }
  },
);
