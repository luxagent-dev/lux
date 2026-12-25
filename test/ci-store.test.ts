// CI artifacts live on the self-hosted CI machine instead of GitHub's quota.
// Ways the store can fail, each checked through the real command line:
// - A consumer reads a half-written artifact while its producer still writes.
// - An upload loses a file, flattens paths differently than GitHub did, or
//   picks up hidden files that GitHub ignored.
// - A missing required output passes silently.
// - A same-name upload in the same attempt silently replaces evidence, or a
//   retried attempt cannot replace the earlier attempt's output.
// - A consumer reads another run's artifact or an expired one.
// - Expired artifacts or abandoned partial writes stay on disk forever, or the
//   store grows past its size limit.
// - Pattern downloads merge artifacts into one folder.
// - Files are created without group access, or keep the writer's own group
//   instead of the store's, so another runner account cannot read or delete
//   them.
// - Running outside the CI machine fails with an unclear error.
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { join } from "node:path";

const run = promisify(execFile);
const script = join(process.cwd(), "scripts/ci-store.mjs");

async function fixture() {
  const base = await mkdtemp(join(tmpdir(), "lux-ci-store-"));
  const store = join(base, "store"),
    workspace = join(base, "work");
  await mkdir(store, { mode: 0o2770 });
  // Give the store a group other than the one workspace files get, like the
  // shared CI group on the runner machine.
  await mkdir(workspace, { recursive: true });
  const own = (await stat(workspace)).gid;
  const other = execFileSync("id", ["-G"], { encoding: "utf8" })
    .trim()
    .split(/\s+/)
    .map(Number)
    .find((gid) => gid !== own);
  if (other !== undefined) execFileSync("chgrp", [String(other), store]);
  // Linux ignores the set-group bit in mkdir's mode; set it like CI setup does.
  await chmod(store, 0o2770);
  await mkdir(join(workspace, "test-results/nested"), { recursive: true });
  await mkdir(join(workspace, ".cache/ci-cases/a/test-results"), {
    recursive: true,
  });
  await writeFile(join(workspace, "receipt.json"), '{"ok":true}\n');
  await writeFile(join(workspace, "test-results/ci-budget.json"), "{}\n");
  await writeFile(join(workspace, "test-results/ci-feedback.json"), "[]\n");
  await writeFile(join(workspace, "test-results/nested/log.txt"), "log\n");
  await writeFile(join(workspace, "test-results/.hidden"), "secret\n");
  await writeFile(
    join(workspace, ".cache/ci-cases/a/test-results/case.json"),
    "{}\n",
  );
  return { base, store, workspace };
}

function cli(
  f: { store: string; workspace: string },
  args: string[],
  env: Record<string, string> = {},
) {
  return run("node", [script, ...args], {
    cwd: f.workspace,
    env: {
      ...process.env,
      LUX_CI_STORE: f.store,
      GITHUB_RUN_ID: "100",
      GITHUB_RUN_ATTEMPT: "1",
      ...env,
    },
  });
}

async function files(directory: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(directory, {
    recursive: true,
    withFileTypes: true,
  }))
    if (entry.isFile())
      found.push(
        join(entry.parentPath, entry.name).slice(directory.length + 1),
      );
  return found.sort();
}

test("uploads keep GitHub's paths, hidden-file rule, and group access", async () => {
  const f = await fixture();
  try {
    await cli(f, ["put"], {
      INPUT_NAME: "evidence",
      INPUT_PATH: "receipt.json\ntest-results/\n",
      INPUT_RETENTION_DAYS: "3",
    });
    await cli(f, ["put"], {
      INPUT_NAME: "glob",
      INPUT_PATH: "test-results/ci-*.json",
    });
    await cli(f, ["put"], {
      INPUT_NAME: "single",
      INPUT_PATH: "test-results/ci-budget.json",
    });
    await cli(f, ["put"], {
      INPUT_NAME: "cases",
      INPUT_PATH: "test-results/\n.cache/ci-cases/*/test-results/",
      INPUT_INCLUDE_HIDDEN_FILES: "true",
    });
    const out = join(f.base, "out");
    await cli(f, ["get", "evidence", "--dir", join(out, "evidence")]);
    assert.deepEqual(await files(join(out, "evidence")), [
      "receipt.json",
      "test-results/ci-budget.json",
      "test-results/ci-feedback.json",
      "test-results/nested/log.txt",
    ]);
    await cli(f, ["get", "glob", "--dir", join(out, "glob")]);
    assert.deepEqual(await files(join(out, "glob")), [
      "ci-budget.json",
      "ci-feedback.json",
    ]);
    await cli(f, ["get", "single", "--dir", join(out, "single")]);
    assert.deepEqual(await files(join(out, "single")), ["ci-budget.json"]);
    await cli(f, ["get", "cases", "--dir", join(out, "cases")]);
    assert(
      (await files(join(out, "cases"))).includes(
        ".cache/ci-cases/a/test-results/case.json",
      ),
    );
    assert((await files(join(out, "cases"))).includes("test-results/.hidden"));
    const listed = JSON.parse((await cli(f, ["list", "100"])).stdout);
    assert.deepEqual(listed.map((item: { name: string }) => item.name).sort(), [
      "cases",
      "evidence",
      "glob",
      "single",
    ]);
    const entry = listed.find(
      (item: { name: string }) => item.name === "evidence",
    );
    assert.equal(entry.runId, 100);
    assert.equal(entry.attempt, 1);
    assert.equal(entry.expired, false);
    const directory = join(f.store, "runs/100/evidence");
    assert.equal((await stat(directory)).mode & 0o070, 0o070);
    assert.equal(
      (await stat(join(directory, "test-results/nested"))).mode & 0o070,
      0o070,
    );
    assert.equal(
      (await stat(join(directory, "receipt.json"))).mode & 0o060,
      0o060,
    );
    const storeGroup = (await stat(f.store)).gid;
    for (const file of [
      "receipt.json",
      "test-results/nested/log.txt",
      ".lux-store.json",
    ])
      assert.equal((await stat(join(directory, file))).gid, storeGroup, file);
  } finally {
    await rm(f.base, { recursive: true, force: true });
  }
});

test("missing outputs, conflicts, retries, and other runs are explicit", async () => {
  const f = await fixture();
  try {
    await cli(f, ["put"], { INPUT_NAME: "none", INPUT_PATH: "missing.json" });
    assert.deepEqual(JSON.parse((await cli(f, ["list"])).stdout), []);
    await assert.rejects(
      cli(f, ["put"], {
        INPUT_NAME: "none",
        INPUT_PATH: "missing.json",
        INPUT_IF_NO_FILES_FOUND: "error",
      }),
      /No files were found/,
    );
    await cli(f, ["put"], {
      INPUT_NAME: "receipt",
      INPUT_PATH: "receipt.json",
    });
    await assert.rejects(
      cli(f, ["put"], { INPUT_NAME: "receipt", INPUT_PATH: "receipt.json" }),
      /already exists/,
    );
    await writeFile(join(f.workspace, "receipt.json"), '{"ok":"retry"}\n');
    await cli(f, ["put"], {
      INPUT_NAME: "receipt",
      INPUT_PATH: "receipt.json",
      GITHUB_RUN_ATTEMPT: "2",
    });
    await writeFile(join(f.workspace, "receipt.json"), '{"ok":"overwrite"}\n');
    await cli(f, ["put"], {
      INPUT_NAME: "receipt",
      INPUT_PATH: "receipt.json",
      INPUT_OVERWRITE: "true",
      GITHUB_RUN_ATTEMPT: "2",
    });
    const out = join(f.base, "out");
    await cli(f, ["get", "receipt", "--dir", out]);
    assert.equal(
      await readFile(join(out, "receipt.json"), "utf8"),
      '{"ok":"overwrite"}\n',
    );
    await assert.rejects(
      cli(f, ["get", "receipt", "--run", "101", "--dir", out]),
      /not in the CI artifact store/,
    );
    await assert.rejects(
      cli(f, ["get", "receipt"], { LUX_CI_STORE: join(f.base, "absent") }),
      /self-hosted CI machine/,
    );
  } finally {
    await rm(f.base, { recursive: true, force: true });
  }
});

test("jobs that save the same files at once all succeed, and a reader never misses them", async () => {
  const f = await fixture();
  try {
    const save = () =>
      cli(f, ["put"], {
        INPUT_NAME: "queue-app",
        INPUT_PATH: "receipt.json",
        INPUT_KEEP: "true",
      });
    const saved = join(f.store, "runs/100/queue-app/.lux-store.json");
    // Nothing is there yet, so all of these try to be first.
    await Promise.all(Array.from({ length: 6 }, save));
    const first = await readFile(saved, "utf8");
    let writing = true;
    const later = Promise.all(Array.from({ length: 6 }, save)).finally(() => {
      writing = false;
    });
    let reads = 0;
    while (writing) {
      assert.equal(await readFile(saved, "utf8"), first);
      reads++;
      await new Promise((done) => setTimeout(done, 1));
    }
    await later;
    assert(reads > 0);
    assert.deepEqual(await readdir(join(f.store, "tmp")), []);
    // A new attempt of the run still replaces the files.
    await run("node", [script, "put"], {
      cwd: f.workspace,
      env: {
        ...process.env,
        LUX_CI_STORE: f.store,
        GITHUB_RUN_ID: "100",
        GITHUB_RUN_ATTEMPT: "2",
        INPUT_NAME: "queue-app",
        INPUT_PATH: "receipt.json",
        INPUT_KEEP: "true",
      },
    });
    assert.equal(JSON.parse(await readFile(saved, "utf8")).attempt, 2);
  } finally {
    await rm(f.base, { recursive: true, force: true });
  }
});

test("cleanup leaves a new empty folder for the job that is saving into it", async () => {
  const f = await fixture();
  try {
    const [fresh, old] = ["200", "201"].map((id) => join(f.store, "runs", id));
    for (const folder of [fresh!, old!])
      await mkdir(folder, { recursive: true });
    const past = new Date(Date.now() - 7 * 3600000);
    await utimes(old!, past, past);
    // Every save also cleans up.
    await cli(f, ["put"], { INPUT_NAME: "any", INPUT_PATH: "receipt.json" });
    assert((await stat(fresh!)).isDirectory());
    await assert.rejects(stat(old!), { code: "ENOENT" });
  } finally {
    await rm(f.base, { recursive: true, force: true });
  }
});

test("pattern downloads keep one folder per artifact", async () => {
  const f = await fixture();
  try {
    for (const shard of ["unit-1", "images-1"])
      await cli(f, ["put"], {
        INPUT_NAME: `queue-validation-${shard}-abc`,
        INPUT_PATH: "test-results/ci-budget.json",
      });
    await cli(f, ["put"], {
      INPUT_NAME: "queue-receipt-abc",
      INPUT_PATH: "receipt.json",
    });
    const out = join(f.base, "results");
    await cli(f, ["get", "--pattern", "queue-validation-*-abc", "--dir", out]);
    assert.deepEqual(await files(out), [
      "queue-validation-images-1-abc/ci-budget.json",
      "queue-validation-unit-1-abc/ci-budget.json",
    ]);
  } finally {
    await rm(f.base, { recursive: true, force: true });
  }
});

test("expired entries, abandoned writes, and excess size are removed", async () => {
  const f = await fixture();
  try {
    await cli(f, ["put"], {
      INPUT_NAME: "old",
      INPUT_PATH: "receipt.json",
      INPUT_RETENTION_DAYS: "1",
    });
    const meta = join(f.store, "runs/100/old/.lux-store.json");
    const record = JSON.parse(await readFile(meta, "utf8"));
    record.expiresAt = new Date(Date.now() - 1000).toISOString();
    await writeFile(meta, JSON.stringify(record));
    await assert.rejects(cli(f, ["get", "old"]), /expired/);
    assert.deepEqual(JSON.parse((await cli(f, ["list", "100"])).stdout), []);
    const abandoned = join(f.store, "tmp/abandoned");
    await mkdir(abandoned, { recursive: true });
    const yesterday = new Date(Date.now() - 86400000);
    await utimes(abandoned, yesterday, yesterday);
    await cli(f, ["prune"]);
    await assert.rejects(stat(join(f.store, "runs/100/old")));
    await assert.rejects(stat(abandoned));
    await writeFile(join(f.workspace, "big.bin"), Buffer.alloc(2048));
    await cli(f, ["put"], {
      INPUT_NAME: "first",
      INPUT_PATH: "big.bin",
      GITHUB_RUN_ID: "200",
    });
    await cli(f, ["put"], {
      INPUT_NAME: "second",
      INPUT_PATH: "big.bin",
      GITHUB_RUN_ID: "201",
      LUX_CI_STORE_MAX_BYTES: "3000",
    });
    assert.deepEqual(JSON.parse((await cli(f, ["list", "200"])).stdout), []);
    assert.equal(JSON.parse((await cli(f, ["list", "201"])).stdout).length, 1);
  } finally {
    await rm(f.base, { recursive: true, force: true });
  }
});

test("a reader never sees a partial artifact", async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.workspace, "large.bin"), Buffer.alloc(8 << 20, 7));
    const writer = cli(f, ["put"], {
      INPUT_NAME: "large",
      INPUT_PATH: "large.bin",
    });
    const sizes = new Set<number>();
    let done = false;
    void writer.finally(() => (done = true));
    while (!done) {
      try {
        const listed = JSON.parse((await cli(f, ["list"])).stdout);
        if (listed.length) sizes.add(listed[0].size);
      } catch {
        // The store may not exist until the first write creates its folders.
      }
    }
    await writer;
    for (const size of sizes) assert.equal(size, 8 << 20);
  } finally {
    await rm(f.base, { recursive: true, force: true });
  }
});
