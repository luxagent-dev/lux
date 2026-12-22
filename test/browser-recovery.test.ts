// Real Chromium, the real executor and a local site. The browser process is
// frozen to copy a live run where one stuck page ended all testing.
//
// Failures: a page that never loads leaves its tab stuck, so later commands
// time out; a command stopped by its time limit leaves Lux using a closed
// browser, so every later command fails; a browser that cannot close holds up
// the next command; a slow page signs the customer out; a recording lost in a
// restart blocks the next recording; a page that is slow to draw loses its
// screenshot; every click after a restart waits for an element on an empty tab;
// a new tab that is still opening is taken for an empty one;
// a run that finished testing cannot end
// because its browser session is already gone or its browser is frozen.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import { Store } from "../src/sqlite-store.ts";
import { Executor } from "../src/executor.ts";
import { executionTask } from "../src/execution-scope.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";

// Only the browser process itself; ps and other helpers are children too.
const browserProcesses = () =>
  execFileSync("ps", ["-A", "-o", "pid=,ppid=,comm="])
    .toString()
    .trim()
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter(
      ([, parent, ...name]) =>
        Number(parent) === process.pid &&
        /chrom|headless/i.test(name.join(" ")),
    )
    .map(([pid]) => Number(pid));

test("testing continues after a page or the browser gets stuck", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lux-browser-recovery-"));
  const store = new Store(directory);
  const server = createServer((request, response) => {
    if (request.url === "/never") return;
    response.writeHead(200, {
      "content-type": "text/html",
      ...(request.url === "/sign-in" ? { "set-cookie": "session=kept" } : {}),
    });
    const page = `<h1>Cookie: ${request.headers.cookie || "none"}</h1>
      <a id="open" href="/late" target="_blank" rel="noopener">Open</a>
      <button id="write" onclick="const tab = window.open(); setTimeout(() => { tab.document.body.innerHTML = '<button id=late>Late</button>'; }, 500)">Write</button>
      <button id="late">Late</button>`;
    setTimeout(() => response.end(page), request.url === "/late" ? 700 : 0);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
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
      name: "Recovery",
      task: "Open pages",
      maxCostCents: 25,
    }),
  );
  const run = store.insert("run", {
    agentId: agent.id,
    snapshot: { project, agent },
    state: "running",
    phase: "explore",
    deadline: Date.now() + 300000,
    actions: 0,
    verifierSessionIds: [],
  });
  const executor = new Executor(store);
  const act = (action: string, args: object = {}, limit = 55000) =>
    Effect.runPromise(
      executionTask(() =>
        executor.browserAction(run, { identity: "customer", action, ...args }),
      ),
      { signal: AbortSignal.timeout(limit) },
    );
  const receipts: { step: string; ms: number }[] = [];
  const timed = async (step: string, work: () => Promise<unknown>) => {
    const started = Date.now();
    await work();
    receipts.push({ step, ms: Date.now() - started });
    return receipts.at(-1)!.ms;
  };
  let frozen: number[] = [];
  try {
    await act("navigate", { url: `${origin}/sign-in` });

    // Shorten Chromium's 30-second page limit so the test stays quick.
    (await executor.page(run, "customer")).page.setDefaultNavigationTimeout(
      1000,
    );
    await assert.rejects(
      () => act("navigate", { url: `${origin}/never` }),
      /did not finish loading/i,
    );
    await timed("next page after one that never loads", async () => {
      const seen = await act("navigate", { url: `${origin}/account` });
      assert.match(seen.observation.body || "", /session=kept/);
    });

    await act("start_recording");
    frozen = browserProcesses();
    assert(frozen.length, "Chromium is running");
    for (const pid of frozen) process.kill(pid, "SIGSTOP");
    const stopped = await timed("stop a command in a frozen browser", () =>
      assert.rejects(() => act("screenshot", {}, 1000)),
    );
    assert(stopped < 15000, `Stopping took ${stopped} ms`);
    const empty = await timed("click on the empty tab after a restart", () =>
      assert.rejects(
        () => act("click", { selector: "#open" }),
        /no page is open in this tab.*navigate/i,
      ),
    );
    assert(empty < 4000, `The click took ${empty} ms`);
    await timed("next page after a frozen browser", async () => {
      const seen = await act("navigate", { url: `${origin}/account` });
      assert.match(seen.observation.body || "", /Cookie:/);
    });
    for (const [step, opener] of [
      ["click in a new tab that is still opening", "#open"],
      ["click in a new tab that a page fills in", "#write"],
    ] as const) {
      await act("click", { selector: opener });
      await act("tab", { value: "1" });
      await timed(step, () => act("click", { selector: "#late" }));
      await act("close_tab");
    }
    await act("start_recording");
    const saved = await act("save_recording");
    assert(saved.observation.recording);

    await act("navigate", { url: `${origin}/account` });
    await (
      await executor.page(run, "customer")
    ).page.evaluate(() => {
      const until = Date.now() + 9000;
      const draw = () => {
        const frame = Date.now() + 1500;
        while (Date.now() < frame);
        if (Date.now() < until) requestAnimationFrame(draw);
      };
      requestAnimationFrame(draw);
    });
    await timed("screenshot of a page that is slow to draw", async () => {
      const slow = await act("screenshot");
      assert(slow.observation.screenshot);
    });

    // Ending a run waits for open requests; drop the one that never answers.
    server.closeAllConnections();
    // Chromium can drop a session before Lux closes it.
    const devtools = await executor.browser!.newBrowserCDPSession();
    const { targetInfos } = await devtools.send("Target.getTargets");
    const session = targetInfos.find(({ url }) => url.startsWith(origin));
    assert(session?.browserContextId);
    await devtools.send("Target.disposeBrowserContext", {
      browserContextId: session.browserContextId,
    });
    await timed("end a run whose browser session is gone", () =>
      executor.closeRun(run.id),
    );
    assert.equal(executor.identities.size, 0);

    await act("navigate", { url: `${origin}/account` });
    const last = browserProcesses().filter((pid) => !frozen.includes(pid));
    assert(last.length, "Chromium is running");
    frozen = [...frozen, ...last];
    for (const pid of last) process.kill(pid, "SIGSTOP");
    const ended = await timed("end a run in a frozen browser", () =>
      Promise.race([
        executor.closeRun(run.id),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("The run did not end.")), 30000),
        ),
      ]),
    );
    assert(ended < 25000, `Ending took ${ended} ms`);
    assert.equal(executor.identities.size, 0);

    await mkdir("test-results", { recursive: true });
    await writeFile(
      "test-results/browser-recovery.json",
      JSON.stringify({
        command: "node --test test/browser-recovery.test.ts",
        steps: receipts,
      }) + "\n",
    );
  } finally {
    for (const pid of frozen)
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already closed.
      }
    server.closeAllConnections();
    await executor.close();
    store.close();
    await new Promise<void>((done) => server.close(() => done()));
    await rm(directory, { recursive: true, force: true });
  }
});
