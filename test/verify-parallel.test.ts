// Failure cases: the worker still waits for all tests; a failed lane starts more
// work; a sibling/grandchild survives cancellation; parallel receipts overwrite
// one another; preflight failure starts either expensive lane; split gates omit
// checks or start work from the other suite. Native checks must wait for the
// worker image, overlap independent tests, and preserve late failure/cancellation.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";

async function verify(mode: string, suite = "all", localWorker = false) {
  const root = await mkdtemp(join(tmpdir(), "lux-verify-lanes-"));
  await mkdir(join(root, "bin"));
  const stub = `#!${process.execPath}
const fs=require('node:fs'),path=require('node:path');
const root=process.env.VERIFY_ROOT,mode=process.env.VERIFY_MODE;
const role=path.basename(process.argv[1]),args=process.argv.slice(2);
const mark=x=>fs.appendFileSync(path.join(root,'events'),x+'\\n');
const exists=x=>fs.existsSync(path.join(root,x));
const touch=x=>fs.writeFileSync(path.join(root,x),'yes');
const wait=async(name)=>{const end=Date.now()+1500;while(!exists(name)){if(Date.now()>end)process.exit(20);await new Promise(r=>setTimeout(r,10));}};
(async()=>{
 if(role==='node'){
  mark(args.join(' '));if(mode==='preflight-fails')process.exit(6);
  if(args[0]==='test/local-infrastructure.ts'){
   if(!exists('worker-finished')||process.env.LUX_RUNTIME!=='local'||process.env.LUX_WORKER_IMAGE!=='fixture-image')process.exit(21);
   touch('native-started');mark('native-started');
   if(mode==='native-fails')process.exit(11);
   await new Promise(r=>setTimeout(r,40));touch('native-finished');mark('native-finished');
  }
  return;
 }
 if(role==='podman'){
  if(args[0]==='image'){console.log('fixture-image');return;}
  mark('worker-started');touch('worker-started');await wait('checks-started');
  if(mode==='worker-fails')process.exit(9);
  if(mode==='checks-fail'){
   require('node:child_process').spawn(process.execPath,['-e',"setTimeout(()=>require('node:fs').writeFileSync(process.env.VERIFY_ROOT+'/escaped','yes'),1800)"],{stdio:'ignore'});
   touch('grandchild-started');process.on('SIGTERM',()=>{});setInterval(()=>{},100);return;
  }
  await new Promise(r=>setTimeout(r,80));touch('worker-finished');mark('worker-finished');return;
 }
 mark('check '+args.join(' '));touch('checks-started');
 if(args.join(' ')==='run test'&&mode.startsWith('native-')){
  await wait('native-finished');mark('unit-finished');
  if(mode==='native-late-unit-fails')process.exit(7);
 }
if(process.env.VERIFY_SUITE!=='browser')await wait('worker-started');
 if(mode==='checks-fail'){await wait('grandchild-started');process.exit(7);}
 if(mode==='worker-fails'){setInterval(()=>{},100);return;}
 await new Promise(r=>setTimeout(r,30));
})();
`;
  for (const name of ["node", "bun", "podman"])
    await writeFile(join(root, "bin", name), stub, { mode: 0o755 });
  const started = performance.now();
  try {
    const child = spawn(
      process.execPath,
      [
        resolve("scripts/verify.mjs"),
        suite,
        ...(localWorker ? ["--local-worker"] : []),
      ],
      {
        cwd: root,
        env: {
          ...process.env,
          PATH: `${join(root, "bin")}:/usr/bin:/bin`,
          VERIFY_ROOT: root,
          VERIFY_MODE: mode,
          VERIFY_SUITE: suite,
          GITHUB_SHA: "",
          GITHUB_ACTIONS: "",
          LUX_CONTAINER_ENGINE: "podman",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stderr = "";
    child.stderr.on("data", (x) => {
      stderr += x;
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), 8000);
    const status = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", resolve);
    });
    clearTimeout(timer);
    const elapsedMs = performance.now() - started;
    const events = (await readFile(join(root, "events"), "utf8"))
      .trim()
      .split("\n");
    const receipt = JSON.parse(
      await readFile(join(root, "test-results/verification.json"), "utf8"),
    );
    if (mode === "checks-fail") {
      await new Promise((r) => setTimeout(r, 1900));
      await assert.rejects(readFile(join(root, "escaped")), { code: "ENOENT" });
    }
    return { status, events, receipt, elapsedMs, stderr };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("the worker overlaps checks and every completed stage has a receipt", async () => {
  const result = await verify("pass");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.receipt.stages.length, 12);
  assert(result.receipt.stages.every((stage: any) => stage.exitCode === 0));
  assert(
    result.events.indexOf("check run test") <
      result.events.indexOf("worker-finished"),
  );
  assert(
    result.events.indexOf("check run test:browser") >
      result.events.indexOf("worker-finished"),
    "The full local gate must finish core work before starting the browser suite.",
  );
});
test("either failed lane stops its sibling and preserves the original exit result", async () => {
  for (const [mode, status] of [
    ["checks-fail", 7],
    ["worker-fails", 9],
  ] as const) {
    const result = await verify(mode);
    assert.equal(result.status, status, result.stderr);
    assert(result.elapsedMs < 3000, String(result.elapsedMs));
    assert(
      result.receipt.stages.some((stage: any) => stage.state === "cancelled"),
    );
    assert(!result.events.includes("check run test:browser"));
  }
});
test("failed preflight starts no expensive work", async () => {
  const result = await verify("preflight-fails");
  assert.equal(result.status, 6, result.stderr);
  assert.equal(result.receipt.stages.length, 1);
  assert(
    !result.events.some(
      (event: string) =>
        event.startsWith("worker") || event.startsWith("check "),
    ),
  );
});

// The union must retain every full-gate command, with no duplicate expensive work.
test("split core and browser gates preserve the complete gate", async () => {
  const full = await verify("pass");
  const core = await verify("pass", "core");
  const browser = await verify("pass", "browser");
  assert.equal(core.status, 0, core.stderr);
  assert.equal(browser.status, 0, browser.stderr);
  const commands = (result: typeof full) =>
    result.receipt.stages
      .map((s: any) => [s.command, ...s.args].join(" "))
      .filter(
        (s: string) =>
          !s.includes("scripts/doctor.ts") && !s.includes("scripts/migrate.ts"),
      );
  assert.deepEqual(
    [...commands(core), ...commands(browser)].sort(),
    commands(full).sort(),
  );
  assert(!browser.events.includes("worker-started"));
  assert(!core.events.includes("check run test:browser"));
});

test("native worker checks overlap independent tests only after the image is ready", async () => {
  const result = await verify("native-overlap", "core", true);
  assert.equal(result.status, 0, result.stderr);
  assert(
    result.events.indexOf("native-started") >
      result.events.indexOf("worker-finished"),
  );
  assert(
    result.events.indexOf("native-started") <
      result.events.indexOf("unit-finished"),
  );
  assert.equal(
    result.receipt.stages.filter((stage: any) =>
      stage.args.includes("test/local-infrastructure.ts"),
    ).length,
    1,
  );
  await mkdir("test-results/ci-native-overlap", { recursive: true });
  await writeFile(
    "test-results/ci-native-overlap/receipt.json",
    JSON.stringify(
      {
        passed: true,
        command: "node --test test/verify-parallel.test.ts",
        events: result.events,
        stages: result.receipt.stages,
      },
      null,
      2,
    ),
  );
});
test("native failure and late unit failure keep the complete gate failed", async () => {
  for (const [mode, expected] of [
    ["native-fails", 11],
    ["native-late-unit-fails", 7],
  ] as const) {
    const result = await verify(mode, "core", true);
    assert.equal(result.status, expected, result.stderr);
    assert(result.events.includes("native-started"));
    assert(!result.events.includes("check run test:browser"));
  }
  const worker = await verify("worker-fails", "core", true);
  assert.equal(worker.status, 9);
  assert(!worker.events.includes("native-started"));
});
