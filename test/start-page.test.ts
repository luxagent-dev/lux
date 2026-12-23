// Lux's own sandbox startup script, browser bridge and browser server, moved
// from /workspace to a temporary folder, against a real local site.
//
// Failures: an agent spends its budget before it opens the product; a start
// page that cannot open stops the run; the page is opened for checks that must
// follow saved steps; startup without this option changes; every command an
// agent runs loads the server's libraries again, which more than doubles its
// start; a long result is cut off; a failed command looks like a success; an
// agent can't open a screenshot in the turn that takes it, because its name is
// not known yet; a failed screenshot leaves an older one in its place; a
// sandbox restart ends the server and the agent gives up with budget left; two
// commands that fail together start two browsers; a command that never ran looks
// as if it did; the new server lacks the settings that only startup had.
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import {
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { Store } from "./sqlite-store.ts";
import { Runner } from "../src/runner.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { managedSandbox } from "../src/managed-sandbox.ts";

const run = promisify(execFile);
type Request = Parameters<typeof managedSandbox>[0];

test(
  "startup shows an exploring agent the product's start page",
  { timeout: 120000 },
  async (t) => {
    const directory = await realpath(
      await mkdtemp(join(tmpdir(), "lux-start-page-")),
    );
    const store = new Store(join(directory, "store"));
    const runner = new Runner(store);
    let visits = 0;
    const server = createServer((request, response) => {
      if (request.url === "/") visits++;
      response
        .writeHead(200, { "content-type": "text/html" })
        .end(
          '<h1>Model explorer</h1><select id="provider"><option value="deepseek-ai">DeepSeek</option></select>',
        );
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const project = store.insert(
      "project",
      projectSchema.parse({ origin, allowLocal: true }),
    );

    const start = async (
      name: string,
      openStartPage: boolean,
      rules?: object[],
    ) => {
      const root = join(directory, name);
      await mkdir(join(root, "workspace"), { recursive: true });
      const agent = store.insert(
        "agent",
        agentSchema.parse({
          projectId: project.id,
          maxCostCents: 100,
          ...(rules ? { rules } : {}),
        }),
      );
      const active = await runner.startRun(agent.id);
      store.update("run", active.id, { state: "running" });
      const file = (path: string, text: string) => ({
        type: "inline",
        path,
        data: Buffer.from(text).toString("base64"),
      });
      const runtime = managedSandbox(
        {
          agent: { instructions: "Test.", text: { format: { schema: {} } } },
          environment: {
            files: [
              file(
                "/workspace/lux-browser/start.sh",
                `exec "${process.execPath}" "${resolve("dist/native-browser.cjs")}"\n`,
              ),
            ],
            env: {
              LUX_BROWSER_RUN_ID: active.id,
              LUX_LOCAL_RUN_DIRECTORY: join(directory, "store"),
              LUX_BROWSER_OUTPUT_DIR: join(root, "workspace/outputs/browser"),
            },
            setup_commands: [
              { command: "mkdir -p /workspace/outputs/browser", cwd: "/" },
            ],
          },
        } as unknown as Request,
        false,
        openStartPage,
      );
      const move = (text: string) =>
        text
          .replaceAll("/workspace", join(root, "workspace"))
          .replaceAll("/mnt/session", join(root, "session"));
      const config = JSON.parse(move(runtime.config));
      for (const item of config.files)
        item.data = Buffer.from(
          move(Buffer.from(item.data, "base64").toString()),
        ).toString("base64");
      await writeFile(join(root, "config.json"), JSON.stringify(config));
      await writeFile(join(root, "bootstrap.cjs"), move(runtime.bootstrap));
      const { stdout } = await run(
        process.execPath,
        [join(root, "bootstrap.cjs"), join(root, "config.json")],
        { timeout: 90000 },
      );
      const bridge = join(root, "workspace/lux-browser/bridge.cjs");
      const { stdout: tools } = await run(process.execPath, [bridge, "tools"]);
      assert.match(tools, /http_request/, `${name}: the tools work afterwards`);
      assert(tools.length > 5000);
      assert(JSON.parse(tools).tools.length > 3, "A long result is whole");
      await assert.rejects(
        run(process.execPath, [
          bridge,
          "http_request",
          '{"method":"GET","url":"https://outside.example/"}',
        ]),
        (error: { code?: number; stdout?: string }) =>
          error.code === 1 && /^Error: .*scope/i.test(error.stdout ?? ""),
        `${name}: a refused request fails the command`,
      );
      if (name === "explore") {
        const latest = join(root, "workspace/screenshot.jpg");
        const screenshot = () =>
          run(process.execPath, [bridge, "browser", '{"action":"screenshot"}']);
        const saved = (await screenshot()).stdout.match(
          /Screenshot: (.+)/,
        )![1]!;
        assert.deepEqual(await readFile(latest), await readFile(saved));
        assert(runtime.instructions.includes("/workspace/screenshot.jpg"));
        const serving = async () =>
          (
            await run("pgrep", ["-f", `${bridge} serve`]).catch(() => ({
              stdout: "",
            }))
          ).stdout
            .split("\n")
            .filter(Boolean);
        const [server] = await serving();
        // A sandbox restart ends every process and leaves the files.
        process.kill(Number(server), "SIGKILL");
        while ((await serving()).length)
          await new Promise((done) => setTimeout(done, 50));
        const lost = await Promise.allSettled([screenshot(), screenshot()]);
        for (const result of lost) {
          assert.equal(result.status, "rejected");
          assert.match(
            String((result.reason as { stderr?: string }).stderr),
            /did not run.*navigate again/is,
          );
        }
        assert.equal((await serving()).length, 1, "One server replaced it");
        await run(process.execPath, [
          bridge,
          "browser",
          '{"action":"navigate","url":"/again"}',
        ]);
        await screenshot();
        store.update("run", active.id, { state: "paused" });
        await assert.rejects(screenshot());
        await assert.rejects(readFile(latest), /ENOENT/);
      }
      store.update("run", active.id, { state: "completed" });
      return { stdout, instructions: runtime.instructions };
    };

    try {
      await t.test("an exploring run", async () => {
        const { stdout, instructions } = await start("explore", true);
        assert.match(stdout, /Model explorer/);
        assert.match(stdout, /deepseek-ai/);
        assert.equal(visits, 1);
        assert.match(instructions, /start page/i);
      });
      await t.test("a start page that cannot open", async () => {
        const { stdout } = await start("outside", true, [
          { path: "/docs", methods: ["GET"] },
        ]);
        assert.doesNotMatch(stdout, /Model explorer/);
        assert.equal(visits, 1);
      });
      await t.test("a saved check", async () => {
        const { stdout, instructions } = await start("check", false);
        assert.doesNotMatch(stdout, /Model explorer/);
        assert.equal(visits, 1);
        assert.doesNotMatch(instructions, /start page/i);
      });
      const bridge = await readFile("dist/sandbox-browser-bridge.cjs");
      assert(bridge.length < 20000, `Commands load ${bridge.length} bytes`);
      await mkdir("test-results", { recursive: true });
      await writeFile(
        "test-results/start-page.json",
        JSON.stringify({
          command:
            "node scripts/build-native-browser.mjs && node --test test/start-page.test.ts",
          visits,
          bridge: bridge.length,
        }) + "\n",
      );
    } finally {
      // The bridge is detached, so stop the processes started from this folder.
      await run("pkill", ["-f", directory]).catch(() => {});
      // They still write files while closing. pgrep fails when none are left.
      for (let i = 0; i < 100; i++) {
        const running = await run("pgrep", ["-f", directory]).then(
          () => true,
          () => false,
        );
        if (!running) break;
        await new Promise((done) => setTimeout(done, 100));
      }
      await runner.close();
      store.close();
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
      await rm(directory, { recursive: true, force: true });
    }
  },
);
