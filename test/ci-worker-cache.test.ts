// Failures: worker inputs change but reuse continues; CI-only changes invalidate
// reusable inputs; a foreign source, failed validation or changed archive is accepted.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  workerDependencyInputs,
  validateWorkerCache,
} from "../scripts/ci-worker-cache.mjs";

test("worker dependency reuse rejects changed recipes, manifests and archives", async () => {
  const recipe = await readFile("Dockerfile.worker", "utf8");
  const root = await mkdtemp(join(tmpdir(), "lux-worker-cache-"));
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  try {
    git("init", "--quiet");
    await mkdir(join(root, "src"));
    for (const path of [
      "Dockerfile.worker",
      "package.json",
      "bun.lock",
      "src/worker.ts",
      ".containerignore",
    ])
      await writeFile(
        join(root, path),
        path === "Dockerfile.worker" ? recipe : path,
      );
    const commit = () => {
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
      return git("rev-parse", "HEAD");
    };
    const first = commit();
    const inputs = workerDependencyInputs(first, root);
    assert(inputs);
    await mkdir(join(root, "scripts"));
    await writeFile(join(root, "scripts/check.mjs"), "changed CI");
    const ciOnly = commit();
    assert.equal(workerDependencyInputs(ciOnly, root), inputs);
    for (const path of [
      "Dockerfile.worker",
      "package.json",
      "bun.lock",
      ".containerignore",
    ]) {
      await writeFile(join(root, path), "changed " + path);
      assert.notEqual(workerDependencyInputs(commit(), root), inputs, path);
      await writeFile(
        join(root, path),
        path === "Dockerfile.worker" ? recipe : path,
      );
      assert.equal(workerDependencyInputs(commit(), root), inputs);
    }
    await writeFile(
      join(root, "src/worker.ts"),
      "current source replaces old source",
    );
    assert.equal(workerDependencyInputs(commit(), root), inputs);
    const archive = join(root, "worker.oci");
    await writeFile(archive, "immutable image");
    const receipt = {
      sha: first,
      tree: "a".repeat(40),
      workerId: "sha256:" + "b".repeat(64),
      archiveSha256: createHash("sha256")
        .update("immutable image")
        .digest("hex"),
      runId: 123,
      runAttempt: 1,
    };
    const verification = {
      sourceSha: first,
      stages: [
        {
          args: ["test/local-infrastructure.ts"],
          state: "passed",
          exitCode: 0,
        },
      ],
    };
    const budget = { sourceSha: first, correctnessPassed: true };
    const expected = { runId: 123, runAttempt: 1 };
    await validateWorkerCache(
      { receipt, verification, budget },
      expected,
      archive,
    );
    for (const invalid of [
      { receipt: { ...receipt, runId: 124 }, verification, budget },
      { receipt, verification: { ...verification, sourceSha: ciOnly }, budget },
      {
        receipt,
        verification,
        budget: { ...budget, correctnessPassed: false },
      },
      {
        receipt,
        verification: {
          ...verification,
          stages: [
            {
              args: ["test/local-infrastructure.ts"],
              state: "failed",
              exitCode: 1,
            },
          ],
        },
        budget,
      },
    ])
      await assert.rejects(validateWorkerCache(invalid, expected, archive));
    await writeFile(archive, "changed image");
    await assert.rejects(
      validateWorkerCache({ receipt, verification, budget }, expected, archive),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// A deleted candidate ref is an unavailable cache input, not a reason to fetch
// private history without credentials or prevent normal validation.
test("real cache restoration skips unavailable history and rebased images", async () => {
  const root = await mkdtemp(join(tmpdir(), "lux-worker-cache-history-"));
  const recipe = await readFile("Dockerfile.worker", "utf8");
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  try {
    git("init", "--quiet");
    await writeFile(join(root, "Dockerfile.worker"), recipe);
    await writeFile(join(root, "package.json"), "{}");
    await writeFile(join(root, "bun.lock"), "fixture");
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
    const sha = git("rev-parse", "HEAD");
    await mkdir(join(root, "bin"));
    const hash = createHash("sha256").update("image").digest("hex");
    await writeFile(
      join(root, "bin/gh"),
      `#!${process.execPath}
const fs=require('node:fs'),path=require('node:path'),a=process.argv.slice(2);
const sha=${JSON.stringify(sha)},hash=${JSON.stringify(hash)};
const receipt=id=>({sha:id===1?'d'.repeat(40):sha,tree:'a'.repeat(40),workerId:'b'.repeat(64),archiveSha256:hash,runId:id,runAttempt:1});
if(a[0]==='api'){
 if(a[1].includes('/workflows/'))console.log(JSON.stringify({workflow_runs:[1,2,3].map(id=>({id,status:'completed',event:'workflow_dispatch',head_branch:'main',run_attempt:1}))}));
 else {const id=Number(a[1].split('/runs/')[1].split('/')[0]),s=receipt(id).sha;console.log(JSON.stringify({artifacts:['queue-receipt-','queue-acceptance-runtime-0-','queue-worker-'].map(prefix=>({name:prefix+s,expired:false}))}));}
}else{
 const id=Number(a[2]),name=a[a.indexOf('--name')+1],dir=a[a.indexOf('--dir')+1],r=receipt(id);
 fs.mkdirSync(dir,{recursive:true});
 if(name.startsWith('queue-acceptance-')){fs.mkdirSync(path.join(dir,'test-results'));fs.writeFileSync(path.join(dir,'test-results/verification.json'),JSON.stringify({sourceSha:r.sha,stages:[{args:['test/local-infrastructure.ts'],state:'passed',exitCode:0},...(id===3?[{command:'podman',args:['build','-f','Dockerfile.worker'],state:'passed',exitCode:0}]:[])]}));fs.writeFileSync(path.join(dir,'test-results/ci-budget.json'),JSON.stringify({sourceSha:r.sha,correctnessPassed:true}));}
 else {fs.writeFileSync(path.join(dir,'receipt.json'),JSON.stringify(r));if(name.startsWith('queue-worker-'))fs.writeFileSync(path.join(dir,'worker.oci'),'image');}
}`,
      { mode: 0o755 },
    );
    const environment: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${join(root, "bin")}:${process.env.PATH}`,
      GITHUB_ACTIONS: "true",
      GH_TOKEN: "fixture",
      GITHUB_SHA: sha,
    };
    delete environment.NODE_TEST_CONTEXT;
    const result = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import{restoreWorkerCache}from${JSON.stringify(resolve("scripts/ci-worker-cache.mjs"))};await restoreWorkerCache();`,
      ],
      { cwd: root, env: environment, encoding: "utf8", timeout: 15000 },
    );
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const state = JSON.parse(
      await readFile(join(root, "test-results/ci-worker-cache.json"), "utf8"),
    );
    assert.equal(state.state, "validated");
    assert.equal(state.receipt.runId, 3);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
