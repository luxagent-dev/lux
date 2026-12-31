// Failure cases: warm runners reinstall packages; stale indexes loop; missing
// libraries are never repaired; unrelated Chromium failures trigger apt work;
// a failed repair is reported as success; a machine without a Firefox test
// downloads Firefox.
import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp,
  mkdir,
  writeFile,
  readFile,
  readdir,
  rm,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import {
  execFileSync,
  spawnSync,
  type SpawnSyncReturns,
} from "node:child_process";

// Concurrent cache restores must never overwrite another job's live Chromium.
test("browser setup gives concurrent jobs independent caches and exports their location", async () => {
  const action = await readFile(
    ".github/actions/browser-tools/action.yml",
    "utf8",
  );
  const setup = action.match(
    /    - id: image[\s\S]*?      run: \|\n([\s\S]*?)(?=    - uses:)/,
  )?.[1];
  assert.ok(setup);
  const root = await mkdtemp(join(tmpdir(), "lux-browser-owners-"));
  try {
    for (const [os, runner] of [
      ["Linux", "github-hosted"],
      ["Linux", "self-hosted"],
      ["macOS", "github-hosted"],
    ] as const) {
      const caches: string[] = [];
      for (const job of ["runtime", "browser"]) {
        const workspace = join(root, os, runner, job);
        await mkdir(workspace, { recursive: true });
        const output = join(workspace, "output"),
          environment = join(workspace, "env");
        const result: SpawnSyncReturns<string> = spawnSync(
          "/bin/bash",
          ["-eu", "-c", setup.replace(/^        /gm, "")],
          {
            env: {
              ...process.env,
              HOME: root,
              RUNNER_OS: os,
              RUNNER_ENVIRONMENT: runner,
              // Each self-hosted runner has its own tool directory.
              RUNNER_TOOL_CACHE: join(workspace, "tools"),
              GITHUB_WORKSPACE: workspace,
              GITHUB_OUTPUT: output,
              GITHUB_ENV: environment,
            },
            encoding: "utf8",
          },
        );
        assert.equal(result.status, 0, result.stderr);
        const cache = (await readFile(output, "utf8")).match(
          /^browser-cache=(.+)$/m,
        )?.[1];
        assert.ok(cache);
        assert.equal(
          (await readFile(environment, "utf8")).trim(),
          `PLAYWRIGHT_BROWSERS_PATH=${cache}`,
        );
        assert.ok(
          cache.startsWith(`${workspace}/`),
          "The job owns its browser files",
        );
        await mkdir(cache, { recursive: true });
        await writeFile(join(cache, "chromium"), job);
        caches.push(cache);
      }
      const [runtime, browser] = caches;
      assert.ok(runtime);
      assert.ok(browser);
      assert.notEqual(runtime, browser);
      assert.equal(
        await readFile(join(runtime, "chromium"), "utf8"),
        "runtime",
      );
      assert.equal(
        await readFile(join(browser, "chromium"), "utf8"),
        "browser",
      );
    }
    assert.equal(
      (
        action.match(/path: \$\{\{ steps.image.outputs.browser-cache \}\}/g) ||
        []
      ).length,
      2,
      "Restore and save use the owned directory",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

async function run(
  options: {
    missing?: boolean;
    stale?: boolean;
    browser?: string;
    repairFails?: boolean;
    browserOnly?: boolean;
    containerOnly?: boolean;
    firefoxOnly?: boolean;
    hosted?: boolean;
    pages?: boolean;
    missingFont?: string;
  } = {},
) {
  const root = await mkdtemp(join(tmpdir(), "lux-ci-tools-"));
  const bin = join(root, "bin"),
    log = join(root, "calls");
  await mkdir(bin);
  for (const [name, target] of Object.entries({
    touch: "/usr/bin/touch",
    mktemp: "/usr/bin/mktemp",
    rm: "/bin/rm",
    cat: "/bin/cat",
    grep: "/usr/bin/grep",
  }))
    await symlink(target, join(bin, name));
  const stub = async (name: string, body: string) =>
    writeFile(join(bin, name), `#!/bin/bash\nset -eu\n${body}\n`, {
      mode: 0o755,
    });
  await stub("uname", "echo Linux");
  await stub(
    "dpkg-query",
    'if [[ "$3" == "$FONT" ]]; then exit 1; fi; echo "install ok installed"',
  );
  await stub("bash", 'echo "bash $*" >> "$LOG"');
  for (const name of [
    "certutil",
    "podman",
    "slirp4netns",
    "ffmpeg",
    ...(options.missing ? [] : ["pasta"]),
  ])
    await stub(name, ":");
  await stub(
    "sudo",
    `echo "sudo $*" >> "$LOG"\nif [[ "$*" == *install* && "$*" != *install-deps* && "\${STALE:-}" == 1 && ! -e "$STATE/updated" ]]; then exit 100; fi\nif [[ "$*" == *update* ]]; then touch "$STATE/updated"; fi`,
  );
  await stub(
    "npx",
    `echo "npx $*" >> "$LOG"\nif [[ "$*" == *install-deps* ]]; then touch "$STATE/repaired"; fi`,
  );
  await stub(
    "node",
    `if [[ "$*" == node_modules/playwright/cli.js* ]]; then echo "playwright $*" >> "$LOG"; if [[ "$*" == *install-deps* ]]; then touch "$STATE/repaired"; fi; exit 0; fi\necho "browser" >> "$LOG"\nif [[ -n "\${BROWSER:-}" ]] && { [[ ! -e "$STATE/repaired" ]] || [[ "\${REPAIR_FAILS:-}" == 1 ]]; }; then echo "$BROWSER" >&2; exit 1; fi`,
  );
  try {
    const result = spawnSync(
      "/bin/bash",
      [
        resolve("scripts/ci-browser-tools.sh"),
        ...(options.pages
          ? ["pages"]
          : options.browserOnly
            ? ["browser"]
            : options.containerOnly
              ? ["container"]
              : options.firefoxOnly
                ? ["firefox"]
                : []),
      ],
      {
        env: {
          ...process.env,
          PATH: bin,
          STATE: root,
          RUNNER_ENVIRONMENT: options.hosted ? "github-hosted" : "self-hosted",
          FONT: options.missingFont ?? "",
          LOG: log,
          STALE: options.stale ? "1" : "",
          BROWSER: options.browser || "",
          REPAIR_FAILS: options.repairFails ? "1" : "",
        },
        encoding: "utf8",
        timeout: 10000,
      },
    );
    const calls = await readFile(log, "utf8");
    return { ...result, calls };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("a ready native runner launches Chromium without apt work", async () => {
  const result = await run();
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.calls, /apt-get|install-deps/);
  assert.match(result.calls, /browser/);
});
test("missing tools refresh indexes and install once", async () => {
  for (const stale of [false, true]) {
    const result = await run({ missing: true, stale });
    assert.equal(result.status, 0, result.stderr);
    assert.equal((result.calls.match(/apt-get.* update/g) || []).length, 1);
    assert.match(result.calls, /install.*passt/);
    assert.doesNotMatch(result.calls, /install.*podman/);
  }
});
test("only missing Chromium libraries permit one repair, whose result must pass", async () => {
  for (const repairFails of [false, true]) {
    const result = await run({
      browser: "Host system is missing dependencies",
      repairFails,
    });
    assert.equal(result.status, repairFails ? 1 : 0, result.stderr);
    assert.equal((result.calls.match(/install-deps/g) || []).length, 1);
    assert.equal((result.calls.match(/browser/g) || []).length, 2);
  }
  const result = await run({ browser: "Browser crashed unexpectedly" });
  assert.equal(result.status, 1);
  assert.doesNotMatch(result.calls, /apt-get|install-deps/);
});

test("browser-only jobs do not install container networking tools", async () => {
  const result = await run({ missing: true, browserOnly: true });
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.calls, /apt-get.*(passt|podman|slirp)/);
});

// Image builders require Podman and networking, but no host-side browser.
test("container-only setup preserves required tools without installing Chromium", async () => {
  const result = await run({ missing: true, containerOnly: true });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.calls, /install.*passt/);
  assert.doesNotMatch(result.calls, /playwright|browser|sysctl/);
});

test("only a request for Firefox installs it, and installs nothing else", async () => {
  assert.doesNotMatch((await run()).calls, /firefox/);
  const result = await run({ missing: true, firefoxOnly: true });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    result.calls,
    "playwright node_modules/playwright/cli.js install firefox\nbrowser\n",
  );
  const repaired = await run({
    firefoxOnly: true,
    browser: "Host system is missing dependencies",
  });
  assert.equal(repaired.status, 0, repaired.stderr);
  assert.match(repaired.calls, /install-deps firefox/);
});

test("hosted page checks install only missing fonts and never repair a failed launch", async () => {
  const options = { hosted: true, pages: true, missing: true };
  const warm = await run(options);
  assert.equal(warm.status, 0, warm.stderr);
  assert.doesNotMatch(warm.calls, /packages.sh|apt-get|install-deps/);
  const cold = await run({ ...options, missingFont: "fonts-liberation" });
  assert.equal(cold.status, 0, cold.stderr);
  assert.match(
    cold.calls,
    /^bash .github\/actions\/browser-tools\/packages.sh fonts-liberation$/m,
  );
  const full = await run({ hosted: true, missing: true });
  assert.equal(full.status, 0, full.stderr);
  assert.match(full.calls, /packages.sh passt$/m);
  for (const firefoxOnly of [true, false]) {
    const failed = await run({
      hosted: true,
      firefoxOnly,
      browser: "Missing libraries: libx11.so",
    });
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /libx11.so/);
    assert.doesNotMatch(failed.calls, /install-deps|packages.sh|apt-get/);
    assert.equal(failed.calls.match(/^browser$/gm)?.length, 1);
  }
});

// A slow response may keep an idle timeout alive. Only downloads can switch
// mirrors. A failed download must never start dpkg.
test("hosted downloads have a deadline and install offline once", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "lux-apt-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stub = async (name: string, script: string) =>
    writeFile(join(root, name), "#!/bin/bash\nset -eu\n" + script + "\n", {
      mode: 0o755,
    });
  await stub("dpkg", 'echo "$ARCH"');
  await stub("mktemp", 'echo "$RUNNER_TEMP/test.list"');
  // The real indexes of the machine are large.
  await stub("cp", 'echo "cp $*"');
  await stub(
    "sudo",
    `
echo "$*"
if [[ "$*" == *--download-only* ]]; then
  if [[ ! -e "$RUNNER_TEMP/test.list" ]]; then exit 124; fi
  cat "$RUNNER_TEMP/test.list"
  exit "$RESULT"
fi`,
  );
  for (const [arch, mirror] of [
    ["amd64", "archive.ubuntu.com/ubuntu"],
    ["arm64", "mirrors.ocf.berkeley.edu/ubuntu-ports"],
  ] as const) {
    for (const code of [0, 100]) {
      const result = spawnSync(
        "/bin/bash",
        [".github/actions/browser-tools/packages.sh", "ffmpeg"],
        {
          env: {
            ...process.env,
            PATH: root + ":" + process.env.PATH,
            ARCH: arch,
            RUNNER_TEMP: root,
            LUX_APT_CACHE: join(root, "cache"),
            RESULT: String(code),
          },
          encoding: "utf8",
          timeout: 10000,
        },
      );
      assert.equal(result.status, code, result.stderr);
      const commands = result.stdout
        .split("\n")
        .filter((line) => line.includes("apt-get"));
      assert.equal(commands.length, code ? 3 : 4);
      for (const command of commands.slice(0, 3))
        assert.match(command, /^timeout -k 2s \d+s apt-get/);
      assert.match(commands[0]!, /--download-only install .*ffmpeg/);
      assert.match(commands[1]!, /update --error-on=any/);
      assert.match(commands[2]!, /--download-only install .*ffmpeg/);
      // The next job checks its cached packages against these indexes.
      assert.equal(/^cp .*\/cache\/lists\/$/m.test(result.stdout), !code);
      assert.ok(
        result.stdout.includes("https://" + mirror + " noble main universe"),
      );
      if (!code)
        assert.match(commands[3]!, /^apt-get .*--no-download install .*ffmpeg/);
    }
  }
});

// Failure cases: a package that Ubuntu did not list stays in the cache, also as
// a copy under a second name; a listed package counts under another package's
// name; a link counts as a package; a listed package is thrown away.
test("only packages that a package list names stay in the cache", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "lux-apt-check-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cache = join(root, "cache");
  const lists = join(root, "lists");
  await mkdir(cache);
  await mkdir(lists);
  const script = (
    await readFile(".github/actions/browser-tools/packages.sh", "utf8")
  )
    .match(/<<'PY'\n([\s\S]+?)\nPY\n/)![1]!
    .replace("/var/lib/apt/lists", lists);
  const entry = (name: string, version: string, content: string) =>
    `Package: ${name}\nArchitecture: arm64\nVersion: ${version}\nSize: 1\nSHA256: ${createHash("sha256").update(content).digest("hex")}\nDescription: A package\n\n`;
  await writeFile(
    join(lists, "ports_noble_main_binary-arm64_Packages"),
    entry("first", "1.0", "first") +
      entry("tool", "7:6.1-3", "tool") +
      entry("last", "2", "last"),
  );
  for (const [name, content] of [
    ["first_1.0_arm64.deb", "first"],
    ["tool_7%3a6.1-3_arm64.deb", "tool"],
    ["last_2_arm64.deb", "last"],
    ["other_1.0_arm64.deb", "first"],
    ["evil_1_arm64.deb", "evil"],
    ["evil-copy_1_arm64.deb", "evil"],
  ] as const)
    await writeFile(join(cache, name), content);
  await symlink(
    join(cache, "last_2_arm64.deb"),
    join(cache, "link_2_arm64.deb"),
  );
  execFileSync("python3", ["-I", "-", cache, join(root, "no-key")], {
    input: script,
  });
  assert.deepEqual((await readdir(cache)).sort(), [
    "first_1.0_arm64.deb",
    "last_2_arm64.deb",
    "tool_7%3a6.1-3_arm64.deb",
  ]);
});
