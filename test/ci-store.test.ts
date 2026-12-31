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
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";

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
  preload?: string,
) {
  const options = preload ? ["--import", preload] : [];
  return run("node", [...options, script, ...args], {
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

// Stop the child at a real filesystem operation without racing its next write.
async function interrupt(
  base: string,
  operation: "open" | "unlink",
  file: string,
) {
  const hook = join(base, "stop.mjs");
  await writeFile(
    hook,
    `import fs from "node:fs/promises";
     import { syncBuiltinESMExports } from "node:module";
     import { basename } from "node:path";
     process.umask(0o077);
     const original = fs.${operation};
     fs.${operation} = async (path, ...args) => {
       const result = await original(path, ...args);
       if (basename(path) === "${file}") process.exit(73);
       return result;
     };
     syncBuiltinESMExports();`,
  );
  return hook;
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

test("validates the entire manifest and expected file set before restoring", async (t) => {
  const f = await fixture();
  t.after(() => rm(f.base, { recursive: true, force: true }));
  await cli(f, ["put"], {
    INPUT_NAME: "receipt",
    INPUT_PATH: "receipt.json",
  });
  const out = join(f.base, "out");
  const manifest = join(f.store, "runs/100/receipt/.lux-store.json");
  const meta = JSON.parse(await readFile(manifest, "utf8"));
  const restore = (...args: string[]) =>
    cli(f, ["get", "receipt", "--dir", out, ...args]);
  for (const invalid of [
    "../outside.json",
    "/absolute.json",
    "sub/../file.json",
    "sub//file.json",
    ".lux-store.json",
    "sub/.lux-store.json",
    "C:/file.json",
    "sub/./file.json",
    "file\0name",
    1,
    "sub\\file.json",
    "receipt.json",
  ]) {
    await writeFile(
      manifest,
      JSON.stringify({ ...meta, files: ["receipt.json", invalid] }),
    );
    await assert.rejects(restore(), /Invalid artifact file path/);
    await assert.rejects(stat(out), { code: "ENOENT" });
  }
  for (const change of [
    { runId: 101 },
    { name: "other" },
    { expiresAt: "unknown" },
    { files: [] },
    { files: ["receipt.json", "receipt.json/child"] },
    { files: ["child/file", "child"] },
  ]) {
    await writeFile(manifest, JSON.stringify({ ...meta, ...change }));
    await assert.rejects(restore());
    await assert.rejects(stat(out), { code: "ENOENT" });
  }
  await writeFile(
    manifest,
    JSON.stringify({ ...meta, files: ["receipt.json", "other.json"] }),
  );
  await assert.rejects(
    restore("--file", "receipt.json"),
    /Unexpected artifact files/,
  );
  await assert.rejects(stat(out), { code: "ENOENT" });
});

test("restores regular files without following source or destination links", async (t) => {
  const f = await fixture();
  t.after(() => rm(f.base, { recursive: true, force: true }));
  await cli(f, ["put"], {
    INPUT_NAME: "receipt",
    INPUT_PATH: "receipt.json",
  });
  const out = join(f.base, "out");
  const marker = join(f.workspace, "marker.json");
  await writeFile(marker, "{}");
  await symlink(f.workspace, out);
  const restore = () => cli(f, ["get", "receipt", "--dir", out]);
  await assert.rejects(restore(), /ENOTDIR|ELOOP/);
  await rm(out);
  await mkdir(out);
  const output = join(out, "receipt.json");
  await symlink(marker, output);
  await restore();
  assert((await lstat(output)).isFile());
  assert.equal(await readFile(marker, "utf8"), "{}");
  const payload = join(f.store, "runs/100/receipt/receipt.json");
  await rm(payload);
  await link(marker, payload);
  await assert.rejects(restore(), /one link/);
  await rm(payload);
  await symlink(marker, payload);
  await assert.rejects(restore(), /ELOOP/);
  assert.equal(await readFile(output, "utf8"), '{"ok":true}\n');
});

test("listing and restoring require the original run and manifest", async (t) => {
  const f = await fixture();
  t.after(() => rm(f.base, { recursive: true, force: true }));
  await cli(f, ["put"], { INPUT_NAME: "receipt", INPUT_PATH: "receipt.json" });
  const run = join(f.store, "runs/100");
  const manifest = join(run, "receipt/.lux-store.json");
  const copy = join(f.base, "copy");
  await writeFile(copy, await readFile(manifest));
  await rm(manifest);
  await symlink(copy, manifest);
  for (const args of [["list"], ["get", "receipt"]])
    await assert.rejects(cli(f, args), /ELOOP/);
  await rm(manifest);
  await writeFile(manifest, await readFile(copy));
  await symlink(run, join(f.store, "runs/101"), "dir");
  for (const args of [
    ["list", "101"],
    ["get", "receipt", "--run", "101"],
  ])
    await assert.rejects(cli(f, args), /ENOTDIR|ELOOP/);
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
    const restore = (file: string) =>
      cli(f, [
        "get",
        "--pattern",
        "queue-validation-*-abc",
        "--dir",
        out,
        "--file",
        file,
      ]);
    await assert.rejects(restore("other.json"), /Unexpected artifact files/);
    await assert.rejects(stat(out), { code: "ENOENT" });
    await restore("ci-budget.json");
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
    const abandoned = join(f.store, "tmp", "a".repeat(24));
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

test("interrupted uploads leave group-writable folders for cleanup", async () => {
  const f = await fixture();
  try {
    const hook = await interrupt(f.base, "open", "log.txt");
    await assert.rejects(
      cli(
        f,
        ["put"],
        { INPUT_NAME: "logs", INPUT_PATH: "test-results/" },
        hook,
      ),
      { code: 73 },
    );
    const tmp = join(f.store, "tmp");
    const [name] = await readdir(tmp);
    assert(name);
    const staging = join(tmp, name);
    const group = (await stat(f.store)).gid;
    for (const path of [staging, join(staging, "nested")]) {
      const info = await stat(path);
      assert.equal(info.gid, group);
      assert.equal(info.mode & 0o777, 0o770);
    }
    // An interruption just before chmod can leave an unreadable empty child.
    await mkdir(join(staging, "empty"), { mode: 0 });
    const yesterday = new Date(Date.now() - 86400000);
    await utimes(staging, yesterday, yesterday);
    await cli(f, ["prune"]);
    assert.deepEqual(await readdir(tmp), []);
  } finally {
    await rm(f.base, { recursive: true, force: true });
  }
});

test("interrupted deletions leave the name free and the files recoverable by prune", async () => {
  const f = await fixture();
  try {
    const hook = await interrupt(f.base, "unlink", ".lux-store.json");
    const input = { INPUT_NAME: "receipt", INPUT_PATH: "receipt.json" };
    const tmp = join(f.store, "tmp");
    const run = join(f.store, "runs/100");
    const yesterday = new Date(Date.now() - 86400000);
    for (const args of [["prune"], ["remove", "receipt"]]) {
      await cli(f, ["put"], input);
      await assert.rejects(
        cli(f, args, { LUX_CI_STORE_MAX_BYTES: "0" }, hook),
        { code: 73 },
      );
      await cli(f, ["put"], { ...input, GITHUB_RUN_ATTEMPT: "2" });
      const [name] = await readdir(tmp);
      assert(name);
      const leftover = join(tmp, name);
      assert.deepEqual(await readdir(leftover), ["receipt.json"]);
      await utimes(leftover, yesterday, yesterday);
      await cli(f, ["prune"]);
      assert.deepEqual(await readdir(tmp), []);
      assert.deepEqual(await readdir(run), ["receipt"]);
      await cli(f, ["remove", "receipt"]);
    }
  } finally {
    await rm(f.base, { recursive: true, force: true });
  }
});

test("publishing requires real store, staging, run and artifact directories", async () => {
  for (const path of ["", "tmp", "runs", "runs/100", "runs/100/receipt"]) {
    const f = await fixture();
    try {
      const outside = join(f.base, "other");
      await mkdir(outside, { mode: 0o700 });
      const original = await stat(outside);
      const link = path ? join(f.store, path) : join(f.base, "link");
      await mkdir(dirname(link), { recursive: true });
      await symlink(outside, link, "dir");
      await assert.rejects(
        cli(f, ["put"], {
          LUX_CI_STORE: path ? f.store : link,
          INPUT_NAME: "receipt",
          INPUT_PATH: "receipt.json",
          INPUT_OVERWRITE: "true",
        }),
        /ENOTDIR|ELOOP/,
      );
      assert.deepEqual(await readdir(outside), []);
      assert.equal((await stat(outside)).mode, original.mode);
      assert((await lstat(link)).isSymbolicLink());
    } finally {
      await rm(f.base, { recursive: true, force: true });
    }
  }
});

test("removal stays within a run and unlinks only the named artifact", async () => {
  const f = await fixture();
  try {
    await cli(f, ["put"], {
      INPUT_NAME: "receipt",
      INPUT_PATH: "receipt.json",
    });
    const run = join(f.store, "runs/100");
    await symlink(run, join(f.store, "runs/101"), "dir");
    await symlink("missing", join(f.store, "runs/102"), "dir");
    for (const id of ["101", "102"])
      await assert.rejects(
        cli(f, ["remove", "--run", id, "receipt"]),
        /ENOTDIR|ELOOP/,
      );
    await symlink("receipt", join(run, "alias"), "dir");
    await cli(f, ["remove", "alias"]);
    assert.deepEqual(await readdir(run), ["receipt"]);
    assert.equal(
      await readFile(join(run, "receipt/receipt.json"), "utf8"),
      '{"ok":true}\n',
    );
    await cli(f, ["remove", "receipt"]);
    await cli(f, ["remove", "receipt"]);
    assert.deepEqual(await readdir(run), []);
  } finally {
    await rm(f.base, { recursive: true, force: true });
  }
});

test("pruning and replacement preserve other files and active writes", async () => {
  const f = await fixture();
  try {
    const input = { INPUT_NAME: "receipt", INPUT_PATH: "receipt.json" };
    await cli(f, ["put"], input);
    const runs = join(f.store, "runs");
    const outside = join(f.base, "other");
    const other = join(outside, "receipt");
    await mkdir(other, { recursive: true });
    await writeFile(join(other, "note"), "keep");
    const record = JSON.parse(
      await readFile(join(runs, "100/receipt/.lux-store.json"), "utf8"),
    );
    record.expiresAt = new Date(0).toISOString();
    record.runId = 101;
    await writeFile(join(other, ".lux-store.json"), JSON.stringify(record));
    await symlink(outside, join(runs, "101"), "dir");
    await symlink(other, join(runs, "100/receipt/nested"), "dir");
    const active = join(f.store, "tmp", "b".repeat(24));
    const unrelated = join(f.store, "tmp", "other");
    const notes = join(runs, "100/notes");
    await mkdir(active);
    await mkdir(unrelated);
    await mkdir(notes);
    await writeFile(join(notes, "keep.txt"), "keep");
    const yesterday = new Date(Date.now() - 86400000);
    await utimes(unrelated, yesterday, yesterday);
    await utimes(notes, yesterday, yesterday);
    await cli(f, ["put"], { ...input, INPUT_OVERWRITE: "true" });
    await cli(f, ["prune"], { LUX_CI_STORE_MAX_BYTES: "0" });
    await assert.rejects(
      cli(f, ["put"], {
        ...input,
        INPUT_NAME: "notes",
        INPUT_OVERWRITE: "true",
      }),
      /ENOENT/,
    );
    assert.equal(await readFile(join(notes, "keep.txt"), "utf8"), "keep");
    assert.equal(await readFile(join(other, "note"), "utf8"), "keep");
    assert.deepEqual((await readdir(join(f.store, "tmp"))).sort(), [
      "b".repeat(24),
      "other",
    ]);
    assert((await lstat(join(runs, "101"))).isSymbolicLink());
    await assert.rejects(stat(join(runs, "100/receipt")), { code: "ENOENT" });
  } finally {
    await rm(f.base, { recursive: true, force: true });
  }
});

test("prune leaves a replacement that arrives during removal intact", async () => {
  const f = await fixture();
  try {
    await cli(f, ["put"], {
      INPUT_NAME: "receipt",
      INPUT_PATH: "receipt.json",
    });
    const replacement = join(f.base, "replacement");
    await mkdir(replacement);
    await writeFile(join(replacement, "note"), "keep");
    const hook = join(f.base, "replace.mjs");
    await writeFile(
      hook,
      `import fs from "node:fs/promises";
       import { syncBuiltinESMExports } from "node:module";
       import { basename } from "node:path";
       const rename = fs.rename;
       fs.rename = async (from, to) => {
         if (basename(from) === "receipt") {
           await rename(from, "../previous");
           await rename("../replacement", from);
         }
         return rename(from, to);
       };
       syncBuiltinESMExports();`,
    );
    await cli(f, ["prune"], { LUX_CI_STORE_MAX_BYTES: "0" }, hook);
    assert.deepEqual((await readdir(join(f.base, "previous"))).sort(), [
      ".lux-store.json",
      "receipt.json",
    ]);
    assert.equal(
      await readFile(join(f.store, "runs/100/receipt/note"), "utf8"),
      "keep",
    );
    assert.deepEqual(await readdir(join(f.store, "tmp")), []);
  } finally {
    await rm(f.base, { recursive: true, force: true });
  }
});

test("a failed replacement discards only its own staging directory", async () => {
  const f = await fixture();
  try {
    const input = { INPUT_NAME: "receipt", INPUT_PATH: "receipt.json" };
    await cli(f, ["put"], input);
    const active = "c".repeat(24);
    await mkdir(join(f.store, "tmp", active));
    // A file with the reserved manifest name conflicts with the final write.
    await writeFile(join(f.workspace, ".lux-store.json"), "{}");
    await assert.rejects(
      cli(f, ["put"], {
        ...input,
        INPUT_OVERWRITE: "true",
        INPUT_INCLUDE_HIDDEN_FILES: "true",
        INPUT_PATH: ".lux-store.json",
      }),
      /EEXIST/,
    );
    assert.deepEqual(await readdir(join(f.store, "tmp")), [active]);
    assert.equal(
      await readFile(join(f.store, "runs/100/receipt/receipt.json"), "utf8"),
      '{"ok":true}\n',
    );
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
