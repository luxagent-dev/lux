import assert from "node:assert/strict";
import {
  readFile,
  writeFile,
  mkdir,
  mkdtemp,
  readdir,
  copyFile,
  rm,
} from "node:fs/promises";
import { join, resolve, dirname, isAbsolute, relative } from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { tmpdir } from "node:os";

const root = resolve(process.argv[2] || ".");
const output = join(root, ".vercel/output");
const configPath = join(
  output,
  "functions/api/release/migrate.func/.vc-config.json",
);
const config = JSON.parse(await readFile(configPath, "utf8"));
assert.equal(config.runtime, "nodejs24.x");
const receipt = JSON.parse(
  await readFile(join(root, "vercel-build.json"), "utf8"),
);
assert.match(receipt.sha, /^[a-f0-9]{40}$/);
const directory = await mkdtemp(join(tmpdir(), "lux-packaged-migration-"));
let child;
try {
  // Assemble exactly what the provider assembles. No workspace modules, hashed
  // aliases or migration files can be supplied by the checkout during this check.
  const copyTree = async (source, target) => {
    await mkdir(target, { recursive: true });
    for (const entry of await readdir(source, { withFileTypes: true })) {
      if (entry.name === ".vc-config.json") continue;
      const src = join(source, entry.name),
        dst = join(target, entry.name);
      if (entry.isDirectory()) await copyTree(src, dst);
      else await copyFile(src, dst);
    }
  };
  await copyTree(dirname(configPath), directory);
  for (const [target, source] of Object.entries(config.filePathMap || {})) {
    assert(!isAbsolute(target) && !target.split("/").includes(".."));
    assert(!isAbsolute(source) && !source.split("/").includes(".."));
    const input = resolve(root, source);
    assert(
      relative(output, input) !== ".." &&
        !relative(output, input).startsWith("../"),
    );
    await mkdir(dirname(join(directory, target)), { recursive: true });
    await copyFile(input, join(directory, target));
  }
  const launcher = join(directory, "contract.cjs");
  await writeFile(
    launcher,
    `const http=require('node:http');const handler=require('./${config.handler}');const server=http.createServer(handler);server.listen(0,'127.0.0.1',()=>console.log(JSON.stringify({port:server.address().port})));`,
  );
  const env = {
    PATH: process.env.PATH,
    NODE_ENV: "production",
    LUX_BUILD_SOURCE_SHA: receipt.sha,
    NEXT_PUBLIC_CLERK_KEYLESS_DISABLED: "true",
  };
  child = spawn(process.execPath, [launcher], {
    cwd: directory,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let logs = "";
  child.stderr.on("data", (value) => {
    logs += value;
  });
  const port = await new Promise((done, fail) => {
    const timer = setTimeout(
      () => fail(Error("The packaged migration function did not start.")),
      15000,
    );
    let text = "";
    child.stdout.on("data", (value) => {
      text += value;
      for (const line of text.split("\n")) {
        if (!line.startsWith('{"port":')) continue;
        clearTimeout(timer);
        done(JSON.parse(line).port);
        return;
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      fail(Error(`Packaged function exited ${code}: ${logs.slice(-3000)}`));
    });
  });
  const request = (headers = {}, sha = receipt.sha) =>
    fetch(`http://127.0.0.1:${port}/api/release/migrate`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ sha }),
      signal: AbortSignal.timeout(10000),
    });
  assert.equal((await request()).status, 401);
  assert.equal(
    (await request({ authorization: "Bearer invalid" }, "0".repeat(40))).status,
    409,
  );
  assert.equal(
    (await request({ authorization: "Bearer invalid" })).status,
    401,
  );
  const version = execFileSync(
    process.env.LUX_VERCEL_CLI || "vercel",
    ["--version"],
    { encoding: "utf8" },
  ).trim();
  assert.match(version, /66\.6\.0/);
  const help = execFileSync(
    process.env.LUX_VERCEL_CLI || "vercel",
    ["curl", "--help"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  assert(help.includes("--deployment"));
  await mkdir("test-results", { recursive: true });
  await writeFile(
    "test-results/release-contract.json",
    JSON.stringify(
      {
        passed: true,
        sourceSha: receipt.sha,
        realPackagedFunction: true,
        cliVersion: version,
        unauthorizedStatus: 401,
        wrongSourceStatus: 409,
        invalidIdentityStatus: 401,
        mappedFiles: Object.keys(config.filePathMap).length,
        workspaceModulesAvailable: false,
      },
      null,
      2,
    ) + "\n",
  );
} finally {
  if (child && child.exitCode === null) {
    child.kill("SIGTERM");
    await new Promise((done) => child.once("exit", done));
  }
  await rm(directory, { recursive: true, force: true });
}
