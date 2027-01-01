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
import { ciStore } from "./ci-store-fixture.ts";

test("worker dependency reuse rejects changed recipes, manifests and archives", async () => {
  const recipe = await readFile("Dockerfile.worker", "utf8");
  const manifest = {
    type: "module",
    dependencies: { example: "1" },
    scripts: { test: "first" },
  };
  const contents = (path: string) =>
    path === "Dockerfile.worker"
      ? recipe
      : path === "package.json"
        ? JSON.stringify(manifest)
        : path;
  const root = await mkdtemp(join(tmpdir(), "lux-worker-cache-"));
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  try {
    git("init", "--quiet");
    await mkdir(join(root, "src"));
    await mkdir(join(root, "patches"));
    for (const path of [
      "Dockerfile.worker",
      "package.json",
      "bun.lock",
      "patches/checker.patch",
      "src/worker.ts",
      ".containerignore",
    ])
      await writeFile(join(root, path), contents(path));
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
    await writeFile(
      join(root, "package.json"),
      JSON.stringify({ ...manifest, scripts: { test: "new browser fixture" } }),
    );
    assert.equal(
      workerDependencyInputs(commit(), root),
      inputs,
      "Ignored lifecycle and test scripts do not change worker dependencies",
    );
    await writeFile(join(root, "package.json"), contents("package.json"));
    commit();
    for (const path of [
      "Dockerfile.worker",
      "package.json",
      "bun.lock",
      "patches/checker.patch",
      ".containerignore",
    ]) {
      await writeFile(
        join(root, path),
        path === "package.json"
          ? JSON.stringify({ ...manifest, dependencies: { example: "2" } })
          : "changed " + path,
      );
      assert.notEqual(workerDependencyInputs(commit(), root), inputs, path);
      await writeFile(join(root, path), contents(path));
      assert.equal(workerDependencyInputs(commit(), root), inputs);
    }
    await writeFile(
      join(root, "src/worker.ts"),
      "current source replaces old source",
    );
    assert.equal(workerDependencyInputs(commit(), root), inputs);
    for (const directive of ["RUN", "run"]) {
      await writeFile(join(root, "package.json"), contents("package.json"));
      await writeFile(
        join(root, "Dockerfile.worker"),
        recipe.replace(
          "COPY src ./src",
          `${directive} npm --prefix /app run prepare-sdk\nCOPY src ./src`,
        ),
      );
      const consumingScripts = workerDependencyInputs(commit(), root);
      await writeFile(
        join(root, "package.json"),
        JSON.stringify({
          ...manifest,
          scripts: { test: "changed", "prepare-sdk": "new build behavior" },
        }),
      );
      assert.notEqual(
        workerDependencyInputs(commit(), root),
        consumingScripts,
        `${directive} with package-manager options still consumes scripts`,
      );
    }
    await writeFile(join(root, "Dockerfile.worker"), recipe);
    await writeFile(join(root, "package.json"), contents("package.json"));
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

// Linux Podman must reopen its recipe as a file; a subprocess pipe is not a
// regular /dev/stdin file. Exercise the actual cache-load CLI and its cleanup.
test("worker cache loading gives the builder a readable recipe file", async () => {
  const root = await mkdtemp(join(tmpdir(), "lux-worker-cache-load-"));
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  try {
    git("init", "--quiet");
    await writeFile(
      join(root, "Dockerfile.worker"),
      await readFile("Dockerfile.worker"),
    );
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
    const id = "b".repeat(64);
    await mkdir(join(root, "bin"));
    await mkdir(join(root, "test-results/worker-cache"), { recursive: true });
    const archive = join(root, "test-results/worker-cache/image.oci");
    await writeFile(archive, "image");
    const receipt = {
      sha,
      workerId: id,
      archiveSha256: createHash("sha256").update("image").digest("hex"),
      runId: 1,
      runAttempt: 1,
    };
    await writeFile(
      join(root, "test-results/ci-worker-cache.json"),
      JSON.stringify({
        state: "validated",
        sourceSha: sha,
        inputs: workerDependencyInputs(sha, root),
        archive,
        receipt,
        expected: { runId: 1, runAttempt: 1 },
        budget: { sourceSha: sha, correctnessPassed: true },
        verification: {
          sourceSha: sha,
          stages: [
            {
              args: ["test/local-infrastructure.ts"],
              state: "passed",
              exitCode: 0,
            },
          ],
        },
      }),
    );
    await writeFile(
      join(root, "bin/podman"),
      `#!${process.execPath}
const fs=require('node:fs'),a=process.argv.slice(2);
if(a[0]==='image')console.log(JSON.stringify([{Id:${JSON.stringify(id)},Os:'linux',Architecture:'amd64',Config:{WorkingDir:'/app',Labels:{'org.opencontainers.image.revision':${JSON.stringify(sha)}}}}]));
if(a[0]==='build'){const recipe=a[a.indexOf('-f')+1];if(recipe==='-')throw Error('Builder requires a reopenable recipe file.');fs.writeFileSync('built-recipe',fs.readFileSync(recipe));}
`,
      { mode: 0o755 },
    );
    const environment: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${join(root, "bin")}:${process.env.PATH}`,
      GITHUB_SHA: sha,
      LUX_CONTAINER_ENGINE: "podman",
      LUX_WORKER_PLATFORM: "linux/amd64",
    };
    delete environment.NODE_TEST_CONTEXT;
    const result = spawnSync(
      process.execPath,
      [resolve("scripts/ci-worker-cache.mjs"), "load", "fixture-worker"],
      { cwd: root, env: environment, encoding: "utf8", timeout: 15000 },
    );
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(
      await readFile(join(root, "built-recipe"), "utf8"),
      /COPY src \/app\/src/,
    );
    assert.match(
      await readFile(join(root, "built-recipe"), "utf8"),
      /COPY package.json \/app\/package.json/,
    );
    assert.equal(
      JSON.parse(
        await readFile(join(root, "test-results/ci-worker-cache.json"), "utf8"),
      ).state,
      "loaded",
    );
    await assert.rejects(readFile(archive));

    // Node can report ETIMEDOUT after Podman exits zero. Continue only when the
    // exact image really exists and passes the unchanged identity checks.
    const originalState = {
      ...JSON.parse(
        await readFile(join(root, "test-results/ci-worker-cache.json"), "utf8"),
      ),
      state: "validated",
    };
    const hook = join(root, "load-result.mjs");
    await writeFile(
      hook,
      `import{createRequire,syncBuiltinESMExports}from'node:module';
const child=createRequire(import.meta.url)('node:child_process'),execute=child.execFileSync;
child.execFileSync=(command,args,options)=>{
 if(command==='podman'&&args[0]==='load')throw Object.assign(new Error('Fixture import deadline'),{code:'ETIMEDOUT',status:process.env.INCOMPLETE_LOAD?'':0});
 if(command==='podman'&&args[0]==='image'&&process.env.MISSING_IMAGE)throw Object.assign(new Error('Exact image is unavailable'),{status:125,stderr:'Error: fixture: image not known'});
 return execute(command,args,options);
};syncBuiltinESMExports();`,
    );
    for (const [scenario, extra, success] of [
      ["completed", {}, true],
      ["incomplete", { INCOMPLETE_LOAD: "1" }, false],
      ["missing-image", { MISSING_IMAGE: "1" }, true],
    ] as const) {
      await mkdir(join(root, "test-results/worker-cache"), { recursive: true });
      await writeFile(archive, "image");
      await writeFile(
        join(root, "test-results/ci-worker-cache.json"),
        JSON.stringify(originalState),
      );
      await rm(join(root, "built-recipe"));
      const attempt = spawnSync(
        process.execPath,
        [
          "--import",
          hook,
          resolve("scripts/ci-worker-cache.mjs"),
          "load",
          "fixture-worker",
        ],
        {
          cwd: root,
          env: { ...environment, ...extra },
          encoding: "utf8",
          timeout: 15000,
        },
      );
      assert.equal(
        attempt.status === 0,
        success,
        scenario + attempt.stdout + attempt.stderr,
      );
      assert.equal(
        await readFile(join(root, "built-recipe")).then(
          () => true,
          () => false,
        ),
        scenario === "completed",
        scenario,
      );
      if (scenario === "missing-image") {
        const state = JSON.parse(
          await readFile(
            join(root, "test-results/ci-worker-cache.json"),
            "utf8",
          ),
        );
        assert.equal(state.state, "miss");
        assert.equal(state.reason, "incomplete-import");
        assert.equal(state.sourceSha, sha);
      }
      if (scenario !== "completed")
        await writeFile(join(root, "built-recipe"), "reset");
    }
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
    const historicalSha = commit();
    await writeFile(
      join(root, "package.json"),
      JSON.stringify({ scripts: { test: "current UI check" } }),
    );
    const sha = commit();
    await mkdir(join(root, "bin"));
    const hash = createHash("sha256").update("image").digest("hex");
    await writeFile(
      join(root, "bin/gh"),
      `#!${process.execPath}
const a=process.argv.slice(2);
if(a[0]==='api'&&a[1].includes('/workflows/'))console.log(JSON.stringify({workflow_runs:[1,2,3].map(id=>({id,status:'completed',event:'workflow_dispatch',head_branch:'main',run_attempt:1}))}));
else{console.error('Unexpected gh '+a.join(' '));process.exit(1);}`,
      { mode: 0o755 },
    );
    const runReceipt = (id: number) => ({
      sha: id === 1 ? "d".repeat(40) : historicalSha,
      tree: "a".repeat(40),
      workerId: "b".repeat(64),
      archiveSha256: hash,
      runId: id,
      runAttempt: 1,
    });
    const artifacts: Record<string, Record<string, unknown>> = {};
    for (const id of [1, 2, 3]) {
      const r = runReceipt(id);
      artifacts[`${id}/queue-receipt-${r.sha}`] = { "receipt.json": r };
      artifacts[`${id}/queue-acceptance-runtime-0-${r.sha}`] = {
        "test-results/extra.json": {},
        "test-results/verification.json": {
          sourceSha: r.sha,
          stages: [
            {
              args: ["test/local-infrastructure.ts"],
              state: "passed",
              exitCode: 0,
            },
            ...(id === 3
              ? [
                  {
                    command: "podman",
                    args: ["build", "-f", "Dockerfile.worker"],
                    state: "passed",
                    exitCode: 0,
                  },
                ]
              : []),
          ],
        },
        "test-results/ci-budget.json": {
          sourceSha: r.sha,
          correctnessPassed: true,
        },
      };
      artifacts[`${id}/queue-worker-${r.sha}`] = {
        "receipt.json": r,
        "worker.oci": "image",
      };
    }
    const store = await ciStore(root, artifacts);
    const environment: NodeJS.ProcessEnv = {
      ...process.env,
      LUX_CI_STORE: store,
      PATH: `${join(root, "bin")}:${process.env.PATH}`,
      GITHUB_ACTIONS: "true",
      GH_TOKEN: "fixture",
      GITHUB_SHA: sha,
    };
    delete environment.NODE_TEST_CONTEXT;
    const hook = join(root, "history-auth.mjs");
    await writeFile(
      hook,
      `import{createRequire,syncBuiltinESMExports}from'node:module';
const child=createRequire(import.meta.url)('node:child_process'),execute=child.execFileSync;
child.execFileSync=(command,args,options)=>{
 const show=args.indexOf('show');
 if(command==='git'&&show>=0&&args[show+1]===${JSON.stringify(historicalSha + ":package.json")}&&(!args.includes('credential.https://github.com.helper=!gh auth git-credential')||process.env.BLOB_UNAVAILABLE))throw new Error('Private promisor blob needs authenticated history access');
 return execute(command,args,options);
};syncBuiltinESMExports();`,
    );
    const result = spawnSync(
      process.execPath,
      [
        "--import",
        hook,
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
    await assert.rejects(
      readFile(
        join(
          root,
          "test-results/worker-cache/3/acceptance/test-results/extra.json",
        ),
      ),
      { code: "ENOENT" },
    );
    assert.equal(state.receipt.sha, historicalSha);
    assert.equal(state.sourceSha, sha);
    const unavailable = spawnSync(
      process.execPath,
      [
        "--import",
        hook,
        "--input-type=module",
        "-e",
        `import{restoreWorkerCache}from${JSON.stringify(resolve("scripts/ci-worker-cache.mjs"))};await restoreWorkerCache();`,
      ],
      {
        cwd: root,
        env: { ...environment, BLOB_UNAVAILABLE: "1" },
        encoding: "utf8",
        timeout: 15000,
      },
    );
    assert.equal(
      unavailable.status,
      0,
      unavailable.stdout + unavailable.stderr,
    );
    assert.equal(
      JSON.parse(
        await readFile(join(root, "test-results/ci-worker-cache.json"), "utf8"),
      ).state,
      "miss",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
