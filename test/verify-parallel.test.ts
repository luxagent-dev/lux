// Failure cases: the worker still waits for all tests; a failed lane starts more
// work; a sibling/grandchild survives cancellation; parallel receipts overwrite
// one another; preflight failure starts either expensive lane; split gates omit
// checks or start work from the other suite. Native checks must wait for the
// worker image, overlap independent tests, and preserve late failure/cancellation.
// Unit tests beside the hosted tests never run, run the hosted part's files, wait
// for the app, or fail without failing the job.
import test from "node:test";
import { parse } from "yaml";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";

async function verify(
  mode: string,
  suite = "all",
  localWorker = false,
  environment: Record<string, string> = {},
) {
  const root = await mkdtemp(join(tmpdir(), "lux-verify-lanes-"));
  await mkdir(join(root, "bin"));
  const stub = `#!${process.execPath}
const fs=require('node:fs'),path=require('node:path');
const root=process.env.VERIFY_ROOT,mode=process.env.VERIFY_MODE;
const role=path.basename(process.argv[1]),args=process.argv.slice(2);
const mark=x=>fs.appendFileSync(path.join(root,'events'),x+'\\n');
const exists=x=>fs.existsSync(path.join(root,x));
// Mark an event before the touch that lets another step go on, so the order in
// the log is the order in which things happened.
const touch=x=>fs.writeFileSync(path.join(root,x),'yes');
const wait=async(name)=>{const end=Date.now()+1500;while(!exists(name)){if(Date.now()>end)process.exit(20);await new Promise(r=>setTimeout(r,10));}};
(async()=>{
 if(role==='node'){
  if(args[0]==='scripts/ci-worker-cache.mjs'){mark('cache-miss');fs.writeFileSync('test-results/ci-worker-cache.json',JSON.stringify({state:'miss',reason:'incomplete-import',sourceSha:null}));return;}
  mark(args.join(' '));if(mode==='runtime-delegated-overlap'&&args.includes('browser-unit')){await wait('hosted-active');await wait('native-started');touch('delegated-started');}if(mode==='unit-browser-overlap'&&args.includes('browser-unit')){await wait('unit-active');touch('browser-overlap');}if(mode==='preflight-fails')process.exit(6);
  if(mode==='review-cli-fails'&&args.includes('--cli-only'))process.exit(13);
  if(args[0]==='test/local-infrastructure.ts'){
   if(!exists('worker-finished')||process.env.LUX_RUNTIME!=='local'||process.env.LUX_WORKER_IMAGE!=='fixture-image')process.exit(21);
   if(mode==='native-warm-image'&&!exists('production-build-finished'))process.exit(22);
   if(mode==='native-browser-contention'&&exists('hosted-active'))process.exit(23);
   if(mode==='runtime-browser-overlap')await wait('hosted-active');
   mark('native-started');touch('native-started');
   if(mode==='native-fails')process.exit(11);
   if(mode==='runtime-delegated-overlap')await wait('delegated-started');
   if(mode.startsWith('archive-'))await wait('archive-finished');
   await new Promise(r=>setTimeout(r,40));mark('native-finished');touch('native-finished');
  }
  return;
 }
 if(role==='podman'){
  if(args[0]==='image'){console.log('fixture-image');return;}
  if(args[0]==='save'){await wait('native-started');mark('archive-started');if(mode==='archive-fails')process.exit(12);fs.writeFileSync('worker.oci','fixture');mark('archive-finished');touch('archive-finished');return;}
  mark('worker-started');touch('worker-started');await wait('checks-started');
  if(mode==='worker-fails'||mode==='cache-miss-build-fails')process.exit(9);
  if(mode==='checks-fail'){
   require('node:child_process').spawn(process.execPath,['-e',"setTimeout(()=>require('node:fs').writeFileSync(process.env.VERIFY_ROOT+'/escaped','yes'),1800)"],{stdio:'ignore'});
   touch('grandchild-started');process.on('SIGTERM',()=>{});setInterval(()=>{},100);return;
  }
  if(mode==='worker-overlap')await wait('unit-started');
  if(mode==='native-warm-image'){await wait('production-build-started');mark('worker-finished');touch('worker-finished');return;}
  await new Promise(r=>setTimeout(r,80));mark('worker-finished');touch('worker-finished');return;
 }
 mark('check '+args.join(' '));touch('checks-started');
 if(args.join(' ')==='run test'){mark('unit part '+process.env.LUX_TEST_SHARD+' of '+process.env.LUX_TEST_SHARDS);touch('unit-started');}
 if(mode.startsWith('hosted-unit')&&args.join(' ')==='run build')await wait('unit-started');
 if(mode==='hosted-unit-fails'&&args.join(' ')==='run test')process.exit(7);
 if(mode==='unit-browser-overlap'&&args.join(' ')==='run test'){touch('unit-active');await wait('browser-overlap');}

 if(mode==='native-browser-contention'&&args.join(' ')==='run test:hosted-browser'){touch('hosted-active');await new Promise(r=>setTimeout(r,200));fs.unlinkSync(path.join(root,'hosted-active'));mark('hosted-finished');}
 if(mode==='runtime-browser-overlap'&&args.join(' ')==='run test:hosted-browser'){touch('hosted-active');await wait('native-finished');fs.unlinkSync(path.join(root,'hosted-active'));mark('hosted-finished');}
 if(mode==='native-warm-image'&&args.join(' ')==='run build'){mark('production-build-started');touch('production-build-started');await wait('worker-finished');mark('production-build-finished');touch('production-build-finished');}
 if(mode==='runtime-delegated-overlap'&&args.join(' ')==='run test:hosted-browser'){touch('hosted-active');await wait('delegated-started');await wait('native-finished');fs.unlinkSync(path.join(root,'hosted-active'));}
 if(mode==='unit-fails')process.exit(7);
 if(mode==='ui-fails'&&args.join(' ')==='run test:ui')process.exit(14);
 if(args.join(' ')==='run test'&&mode.startsWith('native-')){
  await wait('native-finished');mark('unit-finished');
  if(mode==='native-late-unit-fails')process.exit(7);
 }
if(!['browser','unit','hosted'].includes(process.env.VERIFY_SUITE))await wait('worker-started');
 if(mode==='checks-fail'){await wait('grandchild-started');process.exit(7);}
 if(mode==='worker-fails'){setInterval(()=>{},100);return;}
 await new Promise(r=>setTimeout(r,30));
})();
`;
  for (const name of ["node", "bun", "podman"])
    await writeFile(join(root, "bin", name), stub, { mode: 0o755 });
  if (mode.startsWith("cache-miss")) {
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
    git("init", "--quiet");
    git("add", ".");
    git(
      "-c",
      "user.name=CI",
      "-c",
      "user.email=ci@example.test",
      "-c",
      "core.hooksPath=/dev/null",
      "commit",
      "--quiet",
      "-m",
      "Fixture",
    );
    await mkdir(join(root, ".next"));
    await mkdir(join(root, "test-results"));
    await writeFile(join(root, ".next/BUILD_ID"), "fixture");
    await writeFile(join(root, "next-build.tgz"), "fixture");
    await writeFile(
      join(root, "next-build.json"),
      JSON.stringify({
        sha: git("rev-parse", "HEAD"),
        tree: git("rev-parse", "HEAD^{tree}"),
        runId: process.env.GITHUB_RUN_ID || "local",
        runAttempt: process.env.GITHUB_RUN_ATTEMPT || "1",
        nodeMajor: Number(process.versions.node.split(".")[0]),
        passed: true,
        buildId: "fixture",
        archiveSha256: createHash("sha256").update("fixture").digest("hex"),
      }),
    );
    await writeFile(
      join(root, "test-results/ci-worker-cache.json"),
      JSON.stringify({ state: "validated" }),
    );
  }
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
          // Exercise the fixture's selected lane, independently of the CI job hosting it.
          LUX_CI_IMAGE_REGISTRY: "",
          LUX_CI_WORKER_EXPORT: "",
          LUX_CI_TRACE_LANE: "",
          LUX_CI_REVIEW_CLI_LANE: "",
          ...environment,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stderr = "";
    child.stderr.on("data", (x) => {
      stderr += x;
    });
    // A lane left running never ends by itself, so this turns it into a failed status.
    const timer = setTimeout(() => child.kill("SIGKILL"), 8000);
    const status = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", resolve);
    });
    clearTimeout(timer);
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
    return { status, events, receipt, stderr };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("the worker overlaps checks and every completed stage has a receipt", async () => {
  const result = await verify("worker-overlap");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.receipt.stages.length, 13);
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
    assert(
      result.receipt.stages.some((stage: any) => stage.state === "cancelled"),
    );
    assert(!result.events.includes("check run test:browser"));
  }
});
test("the hosted job also runs its part of the unit tests, before the app is ready", async () => {
  const shards = { LUX_TEST_SHARD: "4", LUX_TEST_SHARDS: "4" };
  const run = (mode: string, part: string) =>
    verify(mode, "hosted", false, { ...shards, LUX_UNIT_SHARD: part });
  const both = await run("hosted-unit", "2/3");
  assert.equal(both.status, 0, both.stderr);
  assert(both.events.includes("unit part 2 of 3"), both.events.join("\n"));
  assert(both.events.includes("check run test:hosted-browser"));
  const failed = await run("hosted-unit-fails", "2/3");
  assert.equal(failed.status, 7, failed.stderr);
  const alone = await run("hosted-alone", "");
  assert.equal(alone.status, 0, alone.stderr);
  assert(!alone.events.includes("check run test"));
  // It stops before the first command, so there is no log to read.
  await assert.rejects(run("hosted-alone", "3/2"), { code: "ENOENT" });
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

test("an incomplete cache import requires a complete source build before native checks", async () => {
  for (const mode of ["cache-miss", "cache-miss-build-fails"]) {
    const result = await verify(mode, "runtime", true, {
      LUX_CI_PRODUCTION_BUILD: "true",
    });
    assert.equal(result.status, mode === "cache-miss" ? 0 : 9, result.stderr);
    assert(result.events.includes("cache-miss"));
    assert(
      result.receipt.stages.some(
        (stage: any) => stage.command === "podman" && stage.args[0] === "build",
      ),
    );
    if (mode === "cache-miss")
      assert(
        result.events.indexOf("native-started") >
          result.events.indexOf("worker-finished"),
      );
    else assert(!result.events.includes("native-started"));
  }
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
test("native browser workers wait for hosted browsers without waiting for unit tests", async () => {
  const result = await verify("native-browser-contention", "core", true);
  assert.equal(result.status, 0, result.stderr);
  assert(
    result.events.indexOf("hosted-finished") <
      result.events.indexOf("native-started"),
  );
  assert(
    result.events.indexOf("native-started") <
      result.events.indexOf("unit-finished"),
  );
  await mkdir("test-results/ci-runtime-browser-order", { recursive: true });
  await writeFile(
    "test-results/ci-runtime-browser-order/receipt.json",
    JSON.stringify(
      {
        passed: true,
        command: "node --test test/verify-parallel.test.ts",
        events: result.events,
        stages: result.receipt.stages,
      },
      null,
      2,
    ) + "\n",
  );
});
test("warm worker images wait for the production build before native browser checks", async () => {
  const result = await verify("native-warm-image", "core", true);
  assert.equal(result.status, 0, result.stderr);
  assert(
    result.events.indexOf("worker-finished") <
      result.events.indexOf("production-build-finished"),
  );
  assert(
    result.events.indexOf("production-build-finished") <
      result.events.indexOf("native-started"),
  );
  assert(
    result.events.indexOf("native-started") <
      result.events.indexOf("unit-finished"),
  );
  await mkdir("test-results/ci-native-build-order", { recursive: true });
  await writeFile(
    "test-results/ci-native-build-order/receipt.json",
    JSON.stringify(
      {
        passed: true,
        command: "node --test test/verify-parallel.test.ts",
        events: result.events,
        stages: result.receipt.stages,
      },
      null,
      2,
    ) + "\n",
  );
});
test("isolated runtime checks overlap hosted checks and propagate native failure", async () => {
  const result = await verify("runtime-browser-overlap", "runtime", true);
  assert.equal(result.status, 0, result.stderr);
  assert(
    result.events.indexOf("native-finished") <
      result.events.indexOf("hosted-finished"),
  );
  const failed = await verify("native-fails", "runtime", true);
  assert.equal(failed.status, 11, failed.stderr);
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

// CPU-heavy unit files and image/Next builds need independent runner budgets.
// Their union must equal the existing complete gate, and any unit failure stays
// a failure even when runtime checks have already passed.
test("separate runtime, unit and browser jobs retain every required command", async () => {
  const full = await verify("pass");
  const runtime = await verify("pass", "runtime");
  const unit = await verify("pass", "unit");
  const browser = await verify("pass", "browser");
  const results = [runtime, unit, browser];
  const commands = (result: typeof full) =>
    result.receipt.stages
      .map((stage: any) => [stage.command, ...stage.args].join(" "))
      .filter(
        (command: string) =>
          !command.includes("scripts/doctor.ts") &&
          !command.includes("scripts/migrate.ts"),
      );
  assert(
    results.every((result) => result.status === 0),
    JSON.stringify(results),
  );
  assert.deepEqual(results.flatMap(commands).sort(), commands(full).sort());
  assert.deepEqual(commands(unit), ["bun run test"]);
  assert(!commands(runtime).includes("bun run test"));
  const failed = await verify("unit-fails", "unit");
  assert.equal(failed.status, 7);
  assert.equal(failed.receipt.stages.at(-1).state, "failed");
});

test("production integration requires every partition before issuing its source receipt", async () => {
  const { jobs } = parse(
    await readFile(".github/workflows/queue-integration.yml", "utf8"),
  );
  assert.deepEqual(
    [...jobs.gate.needs].sort(),
    Object.keys(jobs)
      .filter((name) => name !== "gate")
      .sort(),
  );
  assert.equal(jobs.gate.if, "always()");
  assert(
    jobs.gate.steps.some(
      (step: any) => step.run === "bun scripts/ci-partitions.mjs verify",
    ),
  );
  assert(
    jobs.prepare.steps.some(
      (step: any) => step.run === "node scripts/ci-release-contract.mjs",
    ),
  );
});

test("manual main validation cannot check another branch or bypass queued candidate admission", async () => {
  const workflow = parse(
    await readFile(".github/workflows/queue-integration.yml", "utf8"),
  );
  const snippet = /<<'JS'\n([\s\S]*?)\nJS/.exec(
    workflow.jobs.services.steps[0].run,
  )![1];
  assert(snippet, "The candidate admission script is required.");
  // The queue history is past 1 MiB, where GitHub sends only the raw file and
  // Node's default output limit is too small.
  const root = await mkdtemp(join(tmpdir(), "lux-validation-identity-"));
  const hook = join(root, "transport.mjs");
  await writeFile(
    hook,
    `import {createRequire,syncBuiltinESMExports} from 'node:module';const child=createRequire(import.meta.url)('node:child_process');child.execFileSync=(_file,args,options)=>{if(process.env.VALIDATE_MAIN==='true')throw Error('Diagnostic validation must not need queue admission');const state=JSON.stringify({history:'x'.repeat(2*1024*1024),entries:process.env.DENY_QUEUE?[]:[{phase:'testing',candidate:{sha:process.env.CANDIDATE},attempts:1}]});const output=args.some((arg)=>arg.includes('raw+json'))?state:JSON.stringify({encoding:'none',content:''});if(output.length>(options.maxBuffer??1024*1024))throw Error('ENOBUFS');return output;};syncBuiltinESMExports();`,
  );
  const env = {
    ...process.env,
    GITHUB_REPOSITORY: "luxagent-dev/lux",
    GITHUB_REF: "refs/heads/main",
    GITHUB_SHA: "a".repeat(40),
    CANDIDATE: "a".repeat(40),
    QUEUE_ATTEMPT: "1",
    VALIDATE_MAIN: "true",
  };
  const run = (extra = {}) =>
    execFileSync(
      process.execPath,
      ["--import", hook, "--input-type=module", "-e", snippet],
      { env: { ...env, ...extra }, stdio: "pipe", timeout: 10000 },
    );
  try {
    run();
    assert.throws(() => run({ GITHUB_REF: "refs/heads/dev" }));
    assert.throws(() => run({ CANDIDATE: "b".repeat(40) }));
    run({ VALIDATE_MAIN: "false" });
    assert.throws(() => run({ VALIDATE_MAIN: "false", DENY_QUEUE: "true" }));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// A successful export must overlap native validation, while an export failure
// must cancel native work and retain its original exit code.
test("worker archive overlaps native checks and export failure blocks the gate", async () => {
  const environment = { LUX_CI_WORKER_EXPORT: "true" };
  const result = await verify("archive-pass", "runtime", true, environment);
  assert.equal(result.status, 0, result.stderr);
  assert(
    result.events.indexOf("native-started") <
      result.events.indexOf("archive-finished"),
  );
  assert(
    result.events.indexOf("archive-finished") <
      result.events.indexOf("native-finished"),
  );
  assert(
    result.receipt.stages.some(
      (stage: any) => stage.args[0] === "save" && stage.exitCode === 0,
    ),
  );
  const failed = await verify("archive-fails", "runtime", true, environment);
  assert.equal(failed.status, 12, failed.stderr);
  assert(!failed.events.includes("native-finished"));
});

test("the independent unit lane owns one complete trace browser check", async () => {
  const environment = { LUX_CI_TRACE_LANE: "unit" };
  const unit = await verify("pass", "unit", false, environment);
  const browser = await verify("pass", "browser", false, environment);
  assert.equal(unit.status, 0, unit.stderr);
  assert.equal(browser.status, 0, browser.stderr);
  const traces = (result: typeof unit) =>
    result.receipt.stages.filter((stage: any) =>
      stage.args.includes("test/traces-browser.ts"),
    );
  assert.equal(traces(unit).length, 1);
  assert.equal(traces(browser).length, 0);
  const build = unit.events.indexOf("check run build:local");
  assert(build >= 0 && build < unit.events.indexOf("test/traces-browser.ts"));
});

// The full CLI audit follows its owned browser fixtures. Independent unit
// processes can start or finish in either order; a failed audit still fails CI.
test("unit validation runs the complete review CLI audit after its browser fixtures", async () => {
  const environment = {
    LUX_CI_REVIEW_CLI_LANE: "unit",
    LUX_CI_TRACE_LANE: "unit",
  };
  const result = await verify("pass", "unit", false, environment);
  assert.equal(result.status, 0, result.stderr);
  const audits = result.receipt.stages.filter(
    (stage: any) =>
      stage.args.includes("test/review-browser.ts") &&
      stage.args.includes("--cli-only"),
  );
  assert.equal(audits.length, 1);
  const browserStage = result.receipt.stages.findIndex(
    (stage: any) => stage.args[1] === "browser-unit",
  );
  assert(
    browserStage >= 0 &&
      browserStage <
        result.receipt.stages.findIndex((stage: any) =>
          stage.args.includes("--cli-only"),
        ),
  );
  const failed = await verify("review-cli-fails", "unit", false, environment);
  assert.equal(failed.status, 13, failed.stderr);
  assert.equal(
    failed.receipt.stages.find((stage: any) =>
      stage.args.includes("--cli-only"),
    )?.state,
    "failed",
  );
});

// Independent unit/browser fixtures must overlap without dropping either owner.
test("unit browser checks overlap tests and runtime owns its retained browser journey", async () => {
  const environment = {
    LUX_CI_REVIEW_CLI_LANE: "unit",
    LUX_CI_TRACE_LANE: "unit",
  };
  const unit = await verify("unit-browser-overlap", "unit", false, environment);
  assert.equal(unit.status, 0, unit.stderr);
  assert(unit.events.some((event: string) => event.includes("browser-unit")));
  const runtime = await verify("pass", "runtime", true, environment);
  assert.equal(runtime.status, 0, runtime.stderr);
  assert(
    runtime.events.some(
      (event: string) =>
        event.includes("browser-unit") &&
        event.includes("test/browser-check.ts"),
    ),
  );
});

test("runtime-owned browser checks overlap independent hosted and native fixtures after image load", async () => {
  const result = await verify("runtime-delegated-overlap", "runtime", true, {
    LUX_CI_REVIEW_CLI_LANE: "unit",
  });
  assert.equal(result.status, 0, result.stderr);
  assert(result.receipt.stages.every((stage: any) => stage.exitCode === 0));
});

test("local browser verification includes optional UI and propagates its failure", async () => {
  const passing = await verify("pass", "browser");
  assert.equal(passing.status, 0, passing.stderr);
  assert(passing.events.includes("check run test:ui"));
  const failed = await verify("ui-fails", "browser");
  assert.equal(failed.status, 14, failed.stderr);
  assert.equal(
    failed.receipt.stages.find((stage: any) => stage.args.includes("test:ui"))
      ?.state,
    "failed",
  );
});
