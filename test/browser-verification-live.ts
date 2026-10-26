// Failure cases: a model cannot see image input, reports a normal loading state,
// invents a shared-history requirement, or misses a repeatable save failure.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { randomInt } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { chromium } from "playwright";
import { Store } from "./sqlite-store.ts";
import { Runner } from "../src/runner.ts";
import { AgentsAPI } from "../src/provider.ts";
import { modelEstimate } from "../src/costs.ts";
import { agentSchema, projectSchema, MODEL } from "../src/domain.ts";

assert.equal(
  process.env.LUX_RUN_LIVE,
  "1",
  "Set LUX_RUN_LIVE=1 for two bounded model runs.",
);
const key =
  process.env.OPENAI_API_KEY ||
  (process.env.LUX_LIVE_KEY_FILE
    ? parseEnv(await readFile(process.env.LUX_LIVE_KEY_FILE, "utf8"))
        .OPENAI_API_KEY
    : undefined);
assert(key, "An OpenAI API key is required.");
const directory = await mkdtemp(join(tmpdir(), "lux-visual-live-"));
const code = String(randomInt(10000, 100000));
const imageBrowser = await chromium.launch();
let codeImage: Buffer;
try {
  const page = await imageBrowser.newPage({
    viewport: { width: 520, height: 110 },
  });
  await page.setContent(
    `<canvas width="500" height="100"></canvas><script>const c=document.querySelector('canvas').getContext('2d');c.font='64px sans-serif';c.fillText('${code}',20,75);</script>`,
  );
  codeImage = await page.screenshot({ type: "jpeg", quality: 90 });
} finally {
  await imageBrowser.close();
}
const target = createServer((req, res) => {
  if (req.url === "/visual-code.jpg") {
    res.setHeader("content-type", "image/jpeg");
    res.end(codeImage);
    return;
  }
  res.setHeader("content-type", "text/html");
  const broken = req.url === "/broken";
  res.end(`<!doctype html><html lang="en"><head><title>Document check</title></head><body>
    <h1>Document check</h1><p id="state">Loading</p>
    <label for="draft">Document text</label><input id="draft" value="Baseline document">
    <button id="save">Save</button><button id="reload" onclick="location.reload()">Reload</button>
    <div id="preview">Baseline document</div><div id="status"></div>
    <p>Visual code:</p><img src="/visual-code.jpg" alt="Visual check code" width="520" height="110">
    <section><h2>Document conversation history</h2><p>One document conversation</p></section>
    <section><h2>Global history</h2><p>Zero global conversations</p></section>
    <script>
    setTimeout(()=>document.querySelector('#state').textContent='Ready',1200);
    const saved=localStorage.getItem('saved');if(saved){document.querySelector('#draft').value=saved;document.querySelector('#preview').textContent=saved;}
    document.querySelector('#save').onclick=()=>{const value=document.querySelector('#draft').value;${broken ? "" : "localStorage.setItem('saved',value);"}document.querySelector('#preview').textContent=value;document.querySelector('#status').textContent='Saved';};
    </script></body></html>`);
});
await new Promise<void>((done) => target.listen(0, "127.0.0.1", done));
const origin = `http://127.0.0.1:${(target.address() as { port: number }).port}`;
const store = new Store(directory),
  api = new AgentsAPI(key),
  runner = new Runner(store, api);
const usage = new Map<string, number>();
api.observe = async (session) => {
  const estimate = modelEstimate(session.usage);
  if (estimate) usage.set(session.id, estimate.micros);
  assert(
    [...usage.values()].reduce((a, b) => a + b, 0) < 1_000_000,
    "The total model cost estimate reached $1.",
  );
};
const project = store.insert(
  "project",
  projectSchema.parse({
    origin,
    allowLocal: true,
    notes:
      "Save must preserve document text after Reload. Loading is transient. Document conversation history and global history are separate by design.",
  }),
);
const reports: unknown[] = [];
const sessions = new Set<string>();
let active: string | undefined;
try {
  for (const broken of [false, true]) {
    const path = broken ? "/broken" : "/healthy";
    const agent = store.insert(
      "agent",
      agentSchema.parse({
        projectId: project.id,
        name: broken ? "Save persistence" : "Correct document behavior",
        mode: broken ? "first" : "coverage",
        maxActions: 60,
        maxMinutes: 5,
        maxCostCents: 50,
        requireCleanup: false,
        rules: [{ path, methods: ["GET"], effect: "resource" }],
        task: `Use browser tools only on ${path}; do not use HTTP requests or page source. Wait for Ready after navigation or reload. Read the five-digit number after Visual code from a screenshot. Record exactly one coverage row with key document for the full journey, including that five-digit number in its description. In each of the two required clean passes, update this same row with fresh evidence; do not add a second row for a repeated check. Then replace Document text with a small synthetic sentence, Save, Reload, wait for Ready, and verify the sentence remains in the document preview. Save is required to persist the document. Document conversation history and global history are separate by design, so their different counts are expected. Independently verify any defect. If no defect is confirmed, complete the coverage passes. Do not create accounts, send messages or use any other origin.`,
      }),
    );
    const run = await runner.startRun(agent.id);
    active = run.id;
    const until = Date.now() + 330000;
    while (Date.now() < until) {
      await runner.step(run.id);
      const current = store.get("run", run.id);
      for (const id of [
        current.sessionId,
        current.explorerSessionId,
        ...current.verifierSessionIds,
      ])
        if (id) sessions.add(id);
      if (
        ["completed", "stopped", "blocked", "failed", "paused"].includes(
          current.state,
        )
      )
        break;
      await new Promise((done) => setTimeout(done, 1000));
    }
    const current = store.get("run", run.id);
    const findings = store.forRun("finding", run.id),
      coverage = store.forRun("coverage", run.id),
      evidence = store.forRun("evidence", run.id);
    const report = {
      model: MODEL,
      case: broken ? "save defect" : "correct behavior",
      run: current,
      findings,
      coverage,
      evidence,
      estimatedModelMicros: usage.size
        ? [...usage.values()].reduce((a, b) => a + b, 0)
        : null,
    };
    reports.push(report);
    await mkdir("test-results/browser-verification/live", { recursive: true });
    await writeFile(
      `test-results/browser-verification/live/${broken ? "defect" : "healthy"}.json`,
      JSON.stringify(report, null, 2),
      { mode: 0o600 },
    );
    assert.equal(
      current.state,
      "completed",
      current.error || current.stopReason,
    );
    assert.equal(
      findings.filter((f) => f.status === "confirmed").length,
      broken ? 1 : 0,
    );
    assert(!findings.some((f) => f.status === "suspected"));
    assert(
      coverage.some((row) => row.description.includes(code)),
      "The model must read the random code from image input.",
    );
    assert(evidence.some((e) => e.action.action === "wait"));
    assert(evidence.some((e) => e.observation.screenshot));
    assert(
      !evidence.some((e) => e.kind === "http"),
      "The image code must not be read through HTTP source.",
    );
    if (broken)
      assert(
        evidence.some((e) => e.phase === "verify" && e.kind === "browser"),
      );
    console.log(
      `${broken ? "Defect" : "Healthy"} real-model check passed: ${run.id}`,
    );
    active = undefined;
  }
  await writeFile(
    "test-results/browser-verification/live/acceptance.json",
    JSON.stringify(
      {
        passed: true,
        model: MODEL,
        realModel: true,
        visualCode: code,
        cases: reports.map((r: any) => ({
          case: r.case,
          runId: r.run.id,
          state: r.run.state,
          confirmed: r.findings.filter((f: any) => f.status === "confirmed")
            .length,
        })),
        estimatedModelMicros: usage.size
          ? [...usage.values()].reduce((a, b) => a + b, 0)
          : null,
      },
      null,
      2,
    ),
  );
} finally {
  if (active) {
    await runner.control(active, "stop").catch(() => {});
    for (let i = 0; i < 5; i++) await runner.step(active).catch(() => {});
  }
  await runner.close();
  for (const session of sessions)
    await api
      .closeSession(session)
      .catch(() => console.error(`Session cleanup needs review: ${session}`));
  store.close();
  target.closeAllConnections();
  await new Promise<void>((done) => target.close(() => done()));
  await rm(directory, { recursive: true, force: true });
}
