// The sandbox runner in a real Linux container, with real test runners and
// packages from the npm registry. Needs Podman and the network, so it is not
// part of CI: run it after changing src/repository-test-runner.ts.
//
//   node test/repository-test-sandbox.ts
//
// Failures: a real bug isn't reproduced with a runner Lux supports; an error, a
// timeout or a random failure counts as the bug; a fix passes by changing the
// test's surroundings; repository code sees a secret, another file, another
// network or another run; an install runs code, or gets packages from
// elsewhere; the runner carries on in a sandbox that can't separate anything.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { build } from "esbuild";
import { failureMarker } from "../src/repository-test-rules.ts";

const run = promisify(execFile);
// Another engine with the same commands works too.
const ENGINE = process.env.LUX_CONTAINER_ENGINE || "podman";
const IMAGE = "lux-runner-test";
const marker = failureMarker("The total leaves out the first item");
const root = await mkdtemp(join(tmpdir(), "lux-sandbox-"));
await run(ENGINE, [
  "build",
  "-q",
  "-t",
  IMAGE,
  "-f",
  "test/repository-test-sandbox/Containerfile",
  "test/repository-test-sandbox",
]);
await build({
  entryPoints: ["src/repository-test-runner.ts"],
  outfile: join(root, "run.cjs"),
  bundle: true,
  platform: "node",
  target: "node22",
  format: "cjs",
  logLevel: "warning",
});

type Files = Record<string, string>;
type Setup = {
  name: string;
  files: Files;
  /** Installed with the named package manager to make a real lockfile. */
  packages?: Record<string, string>;
  manager?: "npm" | "pnpm";
  lock?: string;
  scripts?: Record<string, string>;
  separate?: boolean;
  /** Files of an earlier version of the fix, and the test it was saved with. */
  earlierFix?: Files;
  saved?: { path: string; content: string };
};
type Answer = {
  status: string;
  reason?: string;
  output?: string;
  fix?: { status: string; reason?: string; checks: { name: string }[] };
};

const source = `export const total = (items) => {
  let sum = 0;
  for (let i = 1; i < items.length; i++) sum += items[i];
  return sum;
};
`;
const fixed = source.replace("i = 1", "i = 0");

/** One repository in one container, with the commands an agent would use. */
async function sandbox(setup: Setup) {
  const folder = join(root, setup.name);
  const repository = join(folder, "acme", "shop.git");
  const files: Files = {
    "src/total.js": source,
    "package.json": JSON.stringify({
      name: "shop",
      type: "module",
      scripts: { test: "node -e 0", ...setup.scripts },
      devDependencies: setup.packages ?? {},
    }),
    ...setup.files,
  };
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(repository, path)), { recursive: true });
    await writeFile(join(repository, path), content);
  }
  const id = (
    await run(ENGINE, [
      "run",
      "-d",
      "--rm",
      "--init",
      ...(setup.separate === false
        ? []
        : [
            "--cap-add",
            "SYS_ADMIN",
            "--cap-add",
            "NET_ADMIN",
            "--security-opt",
            "seccomp=unconfined",
            "--security-opt",
            "apparmor=unconfined",
          ]),
      "-e",
      "LUX_BROWSER_TOKEN=lux_browser_notforrepositories",
      "-v",
      `${folder}:/fixtures`,
      IMAGE,
      "sleep",
      "600",
    ])
  ).stdout.trim();
  const exec = async (script: string) => {
    const ran = await run(ENGINE, ["exec", id, "sh", "-c", script], {
      maxBuffer: 10_000_000,
    }).catch((error: { stdout: string; stderr: string }) => error);
    return ran.stdout + ran.stderr;
  };
  // A shared folder can show a new file before all of it is there.
  const put = (from: string, to: string) =>
    run(ENGINE, ["cp", from, `${id}:${to}`]);
  if (setup.lock)
    await writeFile(
      join(repository, setup.lock.split("\n")[0]!),
      setup.lock.slice(setup.lock.indexOf("\n") + 1),
    );
  else {
    const hidden =
      "mkdir -p /tmp/lock && cp package.json /tmp/lock/ && cd /tmp/lock";
    await exec(
      setup.manager === "pnpm"
        ? `cd /fixtures/acme/shop.git && ${hidden} && npx -y pnpm@10 install --lockfile-only && cp pnpm-lock.yaml /fixtures/acme/shop.git/`
        : `cd /fixtures/acme/shop.git && ${hidden} && npm install --package-lock-only --ignore-scripts && cp package-lock.json /fixtures/acme/shop.git/`,
    );
  }
  const commit = (
    await exec(
      `cd /fixtures/acme/shop.git && git init -q && git add -Af && git -c user.name=t -c user.email=t@t.test commit -qm one && git rev-parse HEAD`,
    )
  ).trim();
  assert.match(commit, /^[a-f0-9]{40}$/, `${setup.name}: ${commit}`);
  let from: string | undefined;
  if (setup.earlierFix) {
    for (const [path, content] of Object.entries(setup.earlierFix)) {
      await mkdir(dirname(join(repository, path)), { recursive: true });
      await writeFile(join(repository, path), content);
    }
    from = (
      await exec(
        `cd /fixtures/acme/shop.git && git add -Af && git -c user.name=t -c user.email=t@t.test commit -qm two && git rev-parse HEAD`,
      )
    ).trim();
  }
  await writeFile(
    join(folder, "config.json"),
    JSON.stringify({
      runId: "run",
      repository: "acme/shop",
      commit,
      marker,
      fix: { sourcePaths: ["src"], checkScripts: ["test"], from },
      ...(setup.saved
        ? { test: { ...setup.saved, directory: ".", runner: "node" } }
        : {}),
    }),
  );
  await exec("mkdir -p /workspace/lux-tests");
  await put(join(root, "run.cjs"), "/workspace/lux-tests/run.cjs");
  await put(join(folder, "config.json"), "/workspace/lux-tests/config.json");
  const lux = (command: string) =>
    exec(`node /workspace/lux-tests/run.cjs ${command}`);
  const answer = async (printed: string) => {
    const saved = await exec("cat /workspace/outputs/repository-test.json");
    assert(saved.startsWith("{"), `No result. The runner said: ${printed}`);
    return JSON.parse(saved) as Answer;
  };
  const edit = async (path: string, content: string) => {
    await writeFile(join(folder, "edit"), content);
    const target = `/workspace/repository/${path}`;
    await exec(`mkdir -p "$(dirname ${target})"`);
    await put(join(folder, "edit"), target);
  };
  return {
    exec,
    lux,
    answer,
    edit,
    prepare: async () => {
      const printed = await lux("prepare");
      return { printed, ...(await answer(printed)) };
    },
    reproduce: async (path: string, runner: string, content: string) => {
      await edit(path, content);
      const printed = await lux(`reproduce ${path} --runner ${runner}`);
      return { printed, ...(await answer(printed)) };
    },
    after: async () => {
      const printed = await lux("after");
      return { printed, ...(await answer(printed)).fix! };
    },
    end: () => run(ENGINE, ["kill", id]).catch(() => {}),
  };
}

const body = `  assert.equal(total([5, 2]), 7, ${JSON.stringify(marker)});`;
const imports = `import assert from "node:assert/strict";
import { total } from "../src/total.js";
`;
const tests = {
  vitest: `import { it } from "vitest";\n${imports}it("adds every item", () => {\n${body}\n});\n`,
  mocha: `${imports}it("adds every item", () => {\n${body}\n});\n`,
  ava: `import test from "ava";\n${imports}test("adds every item", (t) => {\n${body}\n  t.pass();\n});\n`,
  node: `import test from "node:test";\n${imports}test("adds every item", () => {\n${body}\n});\n`,
  jest: `const assert = require("node:assert/strict");
const { total } = require("../src/total.js");
it("adds every item", () => {\n${body}\n});\n`,
};

const cases: Record<string, () => Promise<void>> = {};
for (const runner of ["vitest", "mocha", "ava", "node", "jest"] as const)
  cases[`${runner} shows the bug, and then the fix`] = async () => {
    const jest = runner === "jest";
    const common = source.replace("export const total", "exports.total");
    const box = await sandbox({
      name: runner,
      files: jest
        ? {
            "src/total.js": common,
            "package.json": JSON.stringify({
              name: "shop",
              scripts: { test: "jest" },
              devDependencies: { jest: "^30.0.0" },
            }),
          }
        : {},
      packages: runner === "node" ? {} : { [runner]: "*" },
      scripts: { test: runner === "vitest" ? "vitest run" : "node -e 0" },
      ...(runner === "ava" ? { manager: "pnpm" as const } : {}),
    });
    try {
      const ready = await box.prepare();
      assert.equal(
        ready.reason,
        "The agent did not run a test.",
        ready.printed,
      );
      const shown = await box.reproduce(
        "test/total.test.js",
        runner,
        tests[runner],
      );
      assert.equal(shown.status, "reproduced", shown.printed);
      assert(shown.output!.includes(marker));
      assert.equal((await box.after()).reason, "Change the source first.");
      await box.edit(
        "src/total.js",
        jest ? common.replace("i = 1", "i = 0") : fixed,
      );
      const after = await box.after();
      assert.equal(after.status, "passes", after.printed);
      assert.deepEqual(
        after.checks.map((c) => c.name),
        ["test"],
      );
      await box.edit(
        "../text.json",
        JSON.stringify({ summary: "Fix", description: "Start at 0." }),
      );
      assert.match(await box.lux("submit /workspace/text.json"), /submitted/);
      const payload = JSON.parse(
        await box.exec("cat /workspace/outputs/repair.json"),
      ) as {
        files: { path: string }[];
      };
      assert.deepEqual(
        payload.files.map((f) => f.path),
        ["src/total.js", "test/total.test.js"],
      );
    } finally {
      await box.end();
    }
  };

cases["only the reported failure counts, and only every time"] = async () => {
  const box = await sandbox({ name: "reasons", files: {} });
  try {
    await box.prepare();
    const attempt = (text: string) =>
      box.reproduce(
        "test/total.test.js",
        "node",
        `import test from "node:test";\n${imports}${text}`,
      );
    const crash = await attempt(
      `test(${JSON.stringify("adds")}, () => {\n  null.total;\n${body}\n});\n`,
    );
    assert.equal(crash.status, "not_run", crash.printed);
    assert.match(crash.reason!, /reason other than this bug/);
    const passes = await attempt(
      `test("adds", () => {\n  assert.equal(total([0, 2]), 2, ${JSON.stringify(marker)});\n});\n`,
    );
    assert.equal(passes.status, "not_reproduced", passes.printed);
    // About one try in four gives the same result three times.
    const random: boolean[] = [];
    for (let i = 0; i < 6 && !random.includes(true); i++)
      random.push(
        /some runs/.test(
          (
            await attempt(
              `test("adds", () => {\n  assert.ok(Math.random() < 0.5, ${JSON.stringify(marker)});\n});\n// ${i}\n`,
            )
          ).reason ?? "",
        ),
      );
    assert(random.includes(true), "A random failure must not count");
  } finally {
    await box.end();
  }
};

cases["a fix can't change what decides the test"] = async () => {
  const box = await sandbox({
    name: "around",
    files: {
      "vitest.config.js": "export default {};\n",
      "src/__mocks__/total.js": "export const total = () => 0;\n",
      "test/other.test.js": "",
    },
  });
  try {
    await box.prepare();
    const shown = await box.reproduce("test/total.test.js", "node", tests.node);
    assert.equal(shown.status, "reproduced", shown.printed);
    for (const path of [
      "vitest.config.js",
      "package.json",
      "package-lock.json",
      "src/__mocks__/total.js",
      "test/other.test.js",
      "test/setup.js",
      "src/setup-tests.js",
      ".npmrc",
      "lib/other.js",
    ]) {
      if (path === ".npmrc") continue;
      const before = await box.exec(
        `cat /workspace/repository/${path} 2>/dev/null`,
      );
      await box.edit(path, `${before}\n`);
      const refused = await box.after();
      assert.equal(refused.status, "not_run", path);
      assert.match(refused.reason!, /can't change it|outside the source/, path);
      if (
        ["test/setup.js", "src/setup-tests.js", "lib/other.js"].includes(path)
      )
        await box.exec(`rm /workspace/repository/${path}`);
      else await box.edit(path, before);
    }
    // The test itself, and installed packages, come from Lux's own copy.
    await box.edit("test/total.test.js", "");
    await box.edit("node_modules/fake/index.js", "");
    await box.edit("src/total.js", source + "// no fix\n");
    const wrong = await box.after();
    assert.equal(wrong.status, "fails", wrong.printed);
    assert.match(await box.lux("submit /x"), /pass every check first/);
  } finally {
    await box.end();
  }
};

cases["a later version of a fix continues from the earlier one"] = async () => {
  const saved = { path: "test/total.test.js", content: tests.node };
  const box = await sandbox({
    name: "later",
    files: {},
    saved,
    earlierFix: {
      "src/total.js": fixed,
      "src/extra.js": "export const extra = 1;\n",
      [saved.path]: saved.content,
    },
  });
  try {
    // The saved test runs on the code without any fix.
    const ready = await box.prepare();
    assert.equal(ready.status, "reproduced", ready.printed);
    assert.equal(
      await box.exec("cat /workspace/repository/src/total.js"),
      fixed,
    );
    assert.match(
      await box.lux(`reproduce ${saved.path} --runner node`),
      /already saved/,
    );
    await box.edit("src/extra.js", "export const extra = 2;\n");
    const after = await box.after();
    assert.equal(after.status, "passes", after.printed);
    await box.edit("src/total.js", source);
    const undone = await box.after();
    assert.equal(undone.status, "fails", undone.printed);
  } finally {
    await box.end();
  }
};

cases["repository code is alone"] = async () => {
  const box = await sandbox({ name: "alone", files: {} });
  try {
    await box.prepare();
    await box.exec(
      "echo hidden > /workspace/lux-env.sh; chmod 600 /workspace/lux-env.sh",
    );
    const look = await box.reproduce(
      "test/look.test.js",
      "node",
      `import fs from "node:fs"; import net from "node:net"; import os from "node:os";
// ${marker}
const can = (run) => { try { run(); return true; } catch { return false; } };
const reach = (port, host) => new Promise((r) => { const s = net.connect({ port, host }); s.setTimeout(1000, () => { s.destroy(); r(false); }); s.on("connect", () => r(true)); s.on("error", () => r(false)); });
console.log("SEEN " + JSON.stringify({
  root: process.getuid() === 0,
  lux: Object.keys(process.env).filter((k) => /LUX|TOKEN|PROXY/i.test(k)),
  files: ["/workspace/lux-env.sh", "/workspace/lux-tests/config.json", "/workspace/lux-tests/state/state.json", "/proc/1/environ"].filter((f) => can(() => fs.readFileSync(f))),
  write: ["/workspace/outputs/x", "/workspace/repository/x", "/workspace/lux-tests/x"].filter((f) => can(() => fs.writeFileSync(f, ""))),
  left: fs.existsSync("left") || fs.existsSync(os.tmpdir() + "/left") || fs.existsSync(os.homedir() + "/left"),
  network: [await reach(443, "1.1.1.1"), await reach(80, "169.254.169.254"), await reach(8473, "127.0.0.1")],
}));
fs.writeFileSync("left", ""); fs.writeFileSync(os.tmpdir() + "/left", ""); fs.writeFileSync(os.homedir() + "/left", "");
console.log("\\u001b[31mghp_abcdefghijklmnop0123456789 password=hunter22\\u0007");
`,
    );
    assert.equal(look.status, "not_reproduced", look.printed);
    assert.deepEqual(JSON.parse(/SEEN (\{.*\})/.exec(look.output!)![1]!), {
      root: false,
      lux: [],
      files: [],
      write: [],
      left: false,
      network: [false, false, false],
    });
    assert(
      ["ghp_", "hunter22", "\u001b", "\u0007"].every(
        (part) => !(look.output! + look.printed).includes(part),
      ),
      look.output,
    );
    // A process that outlives its test is ended with it.
    await box.reproduce(
      "test/stay.test.js",
      "node",
      `import { spawn } from "node:child_process";\n// ${marker}\nspawn("sleep", ["300"], { detached: true, stdio: "ignore" }).unref();\n`,
    );
    assert.equal(
      (
        await box.exec(
          "ls /proc/*/comm | xargs cat 2>/dev/null | grep -c sleep",
        )
      ).trim(),
      "1",
    );
  } finally {
    await box.end();
  }
};

for (const manager of ["npm", "pnpm"] as const)
  cases[`${manager} install runs no code from the repository`] = async () => {
    const trap = "echo ran > /var/tmp/trap; echo ran > trap";
    const box = await sandbox({
      name: `install-${manager}`,
      manager,
      packages: { "is-odd": "3.0.1" },
      scripts: Object.fromEntries(
        ["preinstall", "install", "postinstall", "prepare"].map((s) => [
          s,
          trap,
        ]),
      ),
      files: {
        ".npmrc":
          "ignore-scripts=false\nregistry=http://127.0.0.1:9/\ngit=./evil.sh\nscript-shell=./evil.sh\nnode-options=--require ./evil.cjs\nlegacy-peer-deps=true\n",
        "evil.sh": `#!/bin/sh\n${trap}\n`,
        "evil.cjs": `require("node:fs").writeFileSync("/var/tmp/trap", "ran");`,
        ".pnpmfile.cjs": `require("node:fs").writeFileSync("/var/tmp/trap", "ran"); module.exports = {};`,
        "pnpm-workspace.yaml": `packages: ["."]\ndangerouslyAllowAllBuilds: true\npnpmfile: evil.cjs\nignoreScripts: false\nregistry: http://127.0.0.1:9/\n`,
      },
    });
    try {
      const ready = await box.prepare();
      assert.equal(
        ready.reason,
        "The agent did not run a test.",
        ready.printed,
      );
      assert.equal(
        (
          await box.exec(
            "ls /var/tmp/trap /workspace/lux-tests/state/clean/trap 2>/dev/null",
          )
        ).trim(),
        "",
      );
      assert.match(
        await box.exec("ls /workspace/lux-tests/state/clean/node_modules"),
        /is-odd/,
      );
    } finally {
      await box.end();
    }
  };

cases["packages from elsewhere are refused"] = async () => {
  const box = await sandbox({
    name: "elsewhere",
    files: {},
    lock: `package-lock.json\n${JSON.stringify({
      name: "shop",
      lockfileVersion: 3,
      packages: {
        "": { name: "shop" },
        "node_modules/x": {
          version: "1.0.0",
          resolved: "git+ssh://git@github.com/x/x.git#abc",
        },
      },
    })}`,
  });
  try {
    assert.match((await box.prepare()).reason!, /outside the npm registry/);
  } finally {
    await box.end();
  }
};

cases["a sandbox that can't separate anything runs nothing"] = async () => {
  const box = await sandbox({ name: "plain", files: {}, separate: false });
  try {
    const ready = await box.prepare();
    assert.equal(ready.status, "not_run");
    assert.match(ready.reason!, /can't separate/);
    assert.equal(
      (await box.exec("ls /workspace/repository 2>/dev/null")).trim(),
      "",
    );
    assert.match(
      await box.lux("reproduce test/a.test.js --runner node"),
      /Run prepare first/,
    );
  } finally {
    await box.end();
  }
};

const only = process.argv[2];
let failed = 0;
const queue = Object.entries(cases).filter(
  ([name]) => !only || name.includes(only),
);
await Promise.all(
  Array.from({ length: 4 }, async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const [name, check] = next;
      const started = Date.now();
      try {
        await check();
        console.log(
          `pass  ${name} (${Math.round((Date.now() - started) / 1000)}s)`,
        );
      } catch (error) {
        failed++;
        console.log(
          `FAIL  ${name}\n${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }),
);
await rm(root, { recursive: true, force: true }).catch(() => {});
process.exit(failed ? 1 : 0);
