import { createArchive } from "./ci-archive.mjs";
import { assertBuildRef } from "./ci-build-ref.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  mkdir,
  appendFile,
  copyFile,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { parseEnv } from "node:util";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import {
  productionBuildIdentity,
  reuseProductionBuild,
  saveProductionBuild,
  validateProductionBuild,
} from "./ci-production-build.mjs";
import { get as getArtifact } from "./ci-store.mjs";
import { countSourceLines } from "./source-lines.mjs";
import { repository } from "../src/repository.ts";
import { removePublisherSettings } from "../src/publisher-environment.ts";

const run = (command, args, options = {}) =>
  execFileSync(command, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
    timeout: 5 * 60 * 1000,
    ...options,
  });
export const functionArchitecture = "x86_64";
// The first bytes of ELF and Mach-O files.
const nativeBinaries = new Set([
  "7f454c46",
  "cffaedfe",
  "cefaedfe",
  "feedfacf",
  "feedface",
  "cafebabe",
]);
const json = async (file) => JSON.parse(await readFile(file, "utf8"));
const digestFile = async (file) => {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
};
export function productionBuildEnvironment(environment, configuration) {
  // It is for a server that people host themselves. The build would leave the
  // homepage links out of every public page.
  for (const { LUX_IDENTITY } of [environment, configuration])
    assert.notEqual(
      LUX_IDENTITY,
      "local",
      "luxagent.dev must not be built with LUX_IDENTITY=local.",
    );
  const build = removePublisherSettings({ ...environment });
  // Building needs no token, so the build and its packages never get it.
  for (const key of Object.keys(build))
    if (key.startsWith("NEXT_PUBLIC_") || key === "VERCEL_TOKEN")
      delete build[key];
  for (const [key, value] of Object.entries(configuration))
    if (key.startsWith("NEXT_PUBLIC_")) build[key] = value;
  return build;
}
export function publicEnvironmentHash(environment) {
  const values = Object.keys(environment)
    .filter((key) => key.startsWith("NEXT_PUBLIC_"))
    .sort()
    .map((key) => [key, environment[key]]);
  return createHash("sha256").update(JSON.stringify(values)).digest("hex");
}
function safeRuntimePath(path) {
  assert.equal(typeof path, "string");
  assert(!isAbsolute(path) && !path.includes("\\") && !path.includes("\0"));
  assert(
    !path
      .split("/")
      .some((part) => part === ".." || /^\.env(?:\.|$)/.test(part)),
    "Runtime file paths must stay inside the artifact and exclude environment files.",
  );
  return path;
}
function inside(directory, file) {
  const path = relative(directory, file);
  return path !== ".." && !path.startsWith("../") && !isAbsolute(path);
}
export async function materializeDeployableOutput(
  directory = ".vercel/output",
) {
  const output = await realpath(directory);
  const root = resolve(output, "../..");
  const configs = [];
  const copied = new Set();
  const resolvedSources = new Map();
  const directoryFiles = new Map();
  const runtimeFiles = async (folder) => {
    if (directoryFiles.has(folder)) return directoryFiles.get(folder);
    const files = [];
    for (const name of (await readdir(folder)).sort()) {
      const file = join(folder, name);
      if ((await stat(file)).isDirectory())
        for (const child of await runtimeFiles(file))
          files.push(`${name}/${child}`);
      else files.push(name);
    }
    directoryFiles.set(folder, files);
    return files;
  };
  const copyRuntime = async (source, destination, ancestors = []) => {
    const original = await realpath(source);
    assert(inside(root, original), "Runtime file escapes the build workspace.");
    assert(
      !ancestors.includes(original),
      "Runtime directory contains a cycle.",
    );
    safeRuntimePath(relative(root, source));
    if ((await stat(original)).isDirectory()) {
      await mkdir(destination, { recursive: true });
      for (const name of await readdir(original))
        await copyRuntime(join(source, name), join(destination, name), [
          ...ancestors,
          original,
        ]);
    } else {
      assert((await stat(original)).isFile(), "Unsupported runtime file.");
      await mkdir(dirname(destination), { recursive: true });
      await copyFile(original, destination);
    }
  };
  const collect = async (folder, ancestors = []) => {
    const actual = await realpath(folder);
    assert(
      !ancestors.includes(actual),
      "Build output contains a directory cycle.",
    );
    for (const name of await readdir(folder)) {
      const file = join(folder, name);
      if ((await stat(file)).isDirectory())
        await collect(file, [...ancestors, actual]);
      else if (name === ".vc-config.json") configs.push(file);
    }
  };
  await collect(output);
  for (const file of configs) {
    const config = await json(file);
    // The CLI records the build machine's architecture. Production runs x86_64,
    // so state it here; outputHash refuses native binaries from any machine.
    if (config.architecture) config.architecture = functionArchitecture;
    for (const [target, source] of Object.entries(config.filePathMap || {})) {
      // Vercel's extra tracing retains this documentation template even when
      // Next excludes environment files. The application never reads it.
      if (target === ".env.example" && source === ".env.example") {
        delete config.filePathMap[target];
        continue;
      }
      safeRuntimePath(target);
      safeRuntimePath(source);
      const original =
        resolvedSources.get(source) || (await realpath(resolve(root, source)));
      resolvedSources.set(source, original);
      assert(
        inside(root, original),
        "Runtime file escapes the build workspace.",
      );
      const destination = inside(output, original)
        ? original
        : join(output, "runtime-files", source);
      if (!inside(output, original) && !copied.has(source)) {
        await copyRuntime(resolve(root, source), destination);
        copied.add(source);
      }
      if ((await stat(destination)).isDirectory()) {
        // Directory aliases from Turbopack must become individual mapped files.
        // A directory-valued mapping is omitted during provider assembly.
        delete config.filePathMap[target];
        for (const child of await runtimeFiles(destination)) {
          const mappedTarget = safeRuntimePath(`${target}/${child}`);
          const mappedSource = safeRuntimePath(
            relative(root, join(destination, child)),
          );
          assert(
            !config.filePathMap[mappedTarget] ||
              config.filePathMap[mappedTarget] === mappedSource,
            "Runtime file mappings conflict.",
          );
          config.filePathMap[mappedTarget] = mappedSource;
        }
      } else config.filePathMap[target] = relative(root, destination);
    }
    await writeFile(file, JSON.stringify(config, null, 2) + "\n");
  }
}
export async function outputHash(directory = ".vercel/output", nodeMajor) {
  const hash = createHash("sha256");
  const output = await realpath(directory);
  const root = resolve(output, "../..");
  const checkedReferences = new Set();
  const visit = async (folder, relative, ancestors) => {
    const actual = await realpath(folder);
    assert(
      !ancestors.includes(actual),
      "Build output contains a directory cycle.",
    );
    for (const name of (await readdir(folder)).sort()) {
      const file = join(folder, name),
        path = relative ? `${relative}/${name}` : name;
      const info = await stat(file);
      if (info.isDirectory()) await visit(file, path, [...ancestors, actual]);
      else {
        assert(info.isFile(), "Build output contains a non-file entry.");
        assert(
          !/^\.env(?:\.|$)/.test(name),
          "Environment files must not enter build artifacts.",
        );
        if (name === ".vc-config.json") {
          const config = await json(file);
          for (const [target, source] of Object.entries(
            config.filePathMap || {},
          )) {
            safeRuntimePath(target);
            safeRuntimePath(source);
            if (checkedReferences.has(source)) continue;
            assert(
              inside(output, resolve(root, source)),
              "Runtime reference is outside the deployable output.",
            );
            checkedReferences.add(source);
            assert(
              inside(output, await realpath(resolve(root, source))),
              "Runtime reference escapes deployable output.",
            );
            assert(
              (await stat(resolve(root, source))).isFile(),
              "Runtime references must map individual files.",
            );
          }
          assert.equal(
            config.architecture ?? functionArchitecture,
            functionArchitecture,
            "A function targets another architecture.",
          );
          if (nodeMajor && config.runtime?.startsWith("nodejs"))
            assert.equal(
              config.runtime,
              `nodejs${nodeMajor}.x`,
              "Build and function Node versions differ.",
            );
        }
        hash.update(`${path}\0${info.mode & 0o777}\0${info.size}\0`);
        let start = true;
        for await (const chunk of createReadStream(file)) {
          assert(
            !start || !nativeBinaries.has(chunk.subarray(0, 4).toString("hex")),
            `A native binary entered the build output: ${path}`,
          );
          start = false;
          hash.update(chunk);
        }
        hash.update("\0");
      }
    }
  };
  await visit(directory, "", []);
  return hash.digest("hex");
}
export async function verifyDeployableOutput(
  receipt,
  directory = ".vercel/output",
) {
  assert.equal(
    (await json(join(directory, "config.json"))).version,
    3,
    "Unsupported Vercel build output.",
  );
  assert.equal(
    await outputHash(directory, receipt.nodeMajor),
    receipt.outputSha256,
    "The checked deployable output changed.",
  );
}
export async function validateDeployableBuild(receipt, expected, archive) {
  await validateProductionBuild(receipt, expected, archive);
  for (const key of ["projectId", "orgId"])
    assert.equal(
      receipt[key],
      expected[key],
      `Deployable build ${key} mismatch.`,
    );
  assert.equal(receipt.environment, "production");
  for (const key of ["outputSha256", "publicEnvironmentSha256"])
    assert.match(receipt[key] || "", /^[a-f0-9]{64}$/);
}
export async function verifyProductionEnvironment(receipt) {
  const project = await json(".vercel/project.json");
  assert.equal(project.projectId, receipt.projectId);
  assert.equal(project.orgId, receipt.orgId);
  const environment = parseEnv(
    await readFile(".vercel/.env.production.local", "utf8"),
  );
  assert.equal(
    publicEnvironmentHash(environment),
    receipt.publicEnvironmentSha256,
    "Production public configuration changed after validation. Build and validate it again.",
  );
}
export async function restoreDeployableBuild(expected) {
  const workflow = JSON.parse(
    run("gh", ["api", `repos/${repository}/actions/runs/${expected.runId}`]),
  );
  assert.equal(
    workflow.conclusion,
    "success",
    "The source integration has not passed.",
  );
  assert.equal(workflow.event, "workflow_dispatch");
  assert.equal(workflow.head_branch, "main");
  assert.equal(workflow.path, ".github/workflows/queue-integration.yml");
  await mkdir("test-results", { recursive: true });
  const directory = await mkdtemp("test-results/vercel-release-");
  try {
    await getArtifact(
      expected.runId,
      `queue-deployable-${expected.sha}`,
      directory,
      { expected: ["vercel-build.json", "vercel-build.tgz"] },
    );
    const receipt = await json(join(directory, "vercel-build.json"));
    const archive = join(directory, "vercel-build.tgz");
    await validateDeployableBuild(
      receipt,
      { ...expected, runAttempt: String(workflow.run_attempt) },
      archive,
    );
    await rm(".vercel/output", { recursive: true, force: true });
    run("tar", ["--same-permissions", "-xzf", archive]);
    await verifyDeployableOutput(receipt);
    await writeFile(
      "vercel-build.json",
      JSON.stringify(receipt, null, 2) + "\n",
    );
    return receipt;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
async function readPublicConfiguration() {
  const environment = parseEnv(
    await readFile(".vercel/.env.production.local", "utf8"),
  );
  const clerkPublishableKey = environment.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY;
  assert.match(
    clerkPublishableKey || "",
    /^pk_(live|test)_/,
    "Production Clerk public configuration must be readable.",
  );
  return { environment, clerkPublishableKey };
}
// Browser tests need only the application. Save it first, so they can start
// while the deployable output of the same build is assembled.
async function createApplication() {
  const identity = productionBuildIdentity();
  const { VERCEL_TOKEN } = process.env;
  assert.equal(process.env.GITHUB_ACTIONS, "true");
  assertBuildRef();
  assert.equal(identity.sha, process.env.CANDIDATE);
  run("git", ["diff", "--quiet", "HEAD"]);
  // An earlier step saved the settings. Only that step needs the Vercel token.
  if (process.env.LUX_EXPECTED_PUBLIC_CONFIGURATION) {
    assert.equal(
      publicEnvironmentHash(
        parseEnv(await readFile(".vercel/.env.production.local", "utf8")),
      ),
      process.env.LUX_EXPECTED_PUBLIC_CONFIGURATION,
      "Public configuration changed after cache selection.",
    );
  }
  await rm(".vercel/output", { recursive: true, force: true });
  run("vercel", ["build", "--prod"], {
    stdio: "inherit",
    env: {
      ...productionBuildEnvironment(
        process.env,
        parseEnv(await readFile(".vercel/.env.production.local", "utf8")),
      ),
      LUX_CI_PREBUILD: "true",
      LUX_BUILD_SOURCE_SHA: identity.sha,
      LUX_BUILD_SOURCE_LINES: String(countSourceLines()),
      LUX_DEPLOYMENT_ID: identity.sha.slice(0, 32),
    },
  });
  run("git", ["diff", "--quiet", "HEAD"]);
  const { environment, clerkPublishableKey } = await readPublicConfiguration();
  const browserAssets = process.env.LUX_CI_SHARED_BROWSER_BUILD === "true";
  if (browserAssets)
    run(process.execPath, ["scripts/build-web.mjs"], {
      env: {
        ...process.env,
        VERCEL_TOKEN: undefined,
        LUX_BUILD_SOURCE_SHA: identity.sha,
      },
    });
  // Tests get a copy without the private keys and settings of this build.
  await saveProductionBuild({
    clerkPublishableKey,
    browserAssets,
    settings: { ...environment, VERCEL_TOKEN },
  });
}
async function createDeployable() {
  const identity = productionBuildIdentity();
  // The release compares these with its own project before it deploys.
  const { projectId, orgId } = await json(".vercel/project.json");
  assert(projectId && orgId, "Production build settings are required.");
  assert.equal(identity.sha, process.env.CANDIDATE);
  run("git", ["diff", "--quiet", "HEAD"]);
  const { environment, clerkPublishableKey } = await readPublicConfiguration();
  // The deployable must come from the build that the browser tests receive.
  const application = await reuseProductionBuild();
  await materializeDeployableOutput();
  assert.equal((await json(".vercel/output/config.json")).version, 3);
  const receipt = {
    ...identity,
    passed: true,
    buildId: application.buildId,
    publicConfiguration: { clerkPublishableKey },
    projectId,
    orgId,
    environment: "production",
    outputSha256: await outputHash(),
    publicEnvironmentSha256: publicEnvironmentHash(environment),
  };
  await verifyProductionEnvironment(receipt);
  // Restoration verifies this hash again. Nothing can modify the assembled
  // output here; a second identical hashing pass before archiving adds no gate.
  await createArchive("vercel-build.tgz", [
    ".vercel/output",
    ".vercel/project.json",
  ]);
  receipt.archiveSha256 = await digestFile("vercel-build.tgz");
  await writeFile("vercel-build.json", JSON.stringify(receipt, null, 2) + "\n");
  console.log(`Deployable production build saved for ${identity.sha}.`);
}
// Strip the Vercel token and publisher settings before the build job receives the file.
export async function removeToken(directory, token) {
  assert(token, "The Vercel token is required.");
  const settings = join(directory, ".env.production.local");
  const source = await readFile(settings, "utf8");
  for (const [name, value] of Object.entries(parseEnv(source)))
    if (/^LUX_QA_/i.test(name))
      assert(!/[\r\n]/.test(value), "Unexpected multiline publisher settings.");
  await writeFile(
    settings,
    source.replace(/^(?:VERCEL_TOKEN|LUX_QA_[A-Z0-9_]+)=.*(\r?\n|$)/gim, ""),
  );
  const remaining = parseEnv(await readFile(settings, "utf8"));
  assert(
    !Object.hasOwn(remaining, "VERCEL_TOKEN"),
    "The downloaded settings still define VERCEL_TOKEN.",
  );
  assert(
    !Object.keys(remaining).some((name) => /^LUX_QA_/i.test(name)),
    "The downloaded file still contains publisher settings.",
  );
  for (const entry of await readdir(directory, {
    recursive: true,
    withFileTypes: true,
  })) {
    assert(!entry.isSymbolicLink(), "Settings must not contain links.");
    if (entry.isFile())
      assert(
        !(await readFile(join(entry.parentPath, entry.name))).includes(token),
        `${entry.name} holds the Vercel token after the settings download.`,
      );
  }
}
async function configure() {
  assert.equal(process.env.GITHUB_ACTIONS, "true");
  assertBuildRef();
  assert.equal(productionBuildIdentity().sha, process.env.CANDIDATE);
  run("vercel", ["pull", "--yes", "--environment=production"], {
    stdio: "ignore",
  });
  await removeToken(".vercel", process.env.VERCEL_TOKEN);
  const publicSha = publicEnvironmentHash(
    parseEnv(await readFile(".vercel/.env.production.local", "utf8")),
  );
  assert(process.env.GITHUB_OUTPUT);
  await appendFile(process.env.GITHUB_OUTPUT, `public-sha=${publicSha}\n`);
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  removePublisherSettings(process.env);
  if (process.argv[2] === "create") {
    await configure();
    await createApplication();
    await createDeployable();
  } else if (process.argv[2] === "create-application")
    await createApplication();
  else if (process.argv[2] === "create-deployable") await createDeployable();
  else if (process.argv[2] === "verify-handover") {
    const identity = productionBuildIdentity();
    assert.equal(identity.sha, process.env.CANDIDATE);
    await validateProductionBuild(
      await json("vercel-build.json"),
      identity,
      "vercel-build.tgz",
    );
  } else if (process.argv[2] === "configure") await configure();
  else
    throw Error(
      "Choose configure, create, create-application, create-deployable, or verify-handover.",
    );
}
