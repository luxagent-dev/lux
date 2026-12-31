// Runs repository and automation tests with a PostgreSQL of their own.
// It uses the installed PostgreSQL, which GitHub's machines have, and otherwise
// a container. Nothing stays after the tests.
import { execFileSync, spawn } from "node:child_process";
import { globSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { Pool } from "pg";
import { automationTests } from "./ci-pages.mjs";

const image = "docker.io/library/postgres:17.6-bookworm";
// The data is thrown away, so there is no reason to wait for the disk.
const settings = ["fsync", "synchronous_commit", "full_page_writes"].flatMap(
  (name) => ["-c", `${name}=off`],
);

async function freePort() {
  const server = createServer();
  await new Promise((done, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => done(undefined));
  });
  const { port } = /** @type {import("node:net").AddressInfo} */ (
    server.address()
  );
  await new Promise((done) => server.close(done));
  return port;
}

/** Starts PostgreSQL and returns how to stop it. */
function startDatabase(port) {
  const [folder] = [
    ...(process.env.PATH ?? "").split(delimiter),
    ...globSync("/usr/lib/postgresql/*/bin"),
    ...globSync("/opt/homebrew/opt/postgresql*/bin"),
  ].filter((path) => path && globSync(join(path, "initdb")).length);
  if (folder) {
    const data = mkdtempSync(join(tmpdir(), "lux-ci-postgres-"));
    const remove = () => rmSync(data, { recursive: true, force: true });
    try {
      execFileSync(
        join(folder, "initdb"),
        ["-D", data, "-U", "lux", "--auth=trust", "--no-sync", "-E", "UTF8"],
        { stdio: ["ignore", "ignore", "inherit"] },
      );
    } catch (error) {
      remove();
      throw error;
    }
    const server = spawn(
      join(folder, "postgres"),
      [
        "-D",
        data,
        "-h",
        "127.0.0.1",
        "-p",
        String(port),
        // Only the port, because the usual folder for the socket needs root.
        "-k",
        "",
        ...settings,
      ],
      { stdio: "ignore" },
    );
    const closed = new Promise((done) => server.once("close", done));
    return async () => {
      server.kill("SIGINT");
      await closed;
      remove();
    };
  }
  const id = execFileSync(
    "podman",
    [
      "run",
      "-d",
      "--rm",
      "-p",
      `127.0.0.1:${port}:5432`,
      "-e",
      "POSTGRES_USER=lux",
      "-e",
      "POSTGRES_HOST_AUTH_METHOD=trust",
      image,
      ...settings,
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
  ).trim();
  return async () => {
    execFileSync("podman", ["stop", "-t", "0", id], { stdio: "ignore" });
  };
}

async function createDatabase(port) {
  const pool = new Pool({
    connectionString: `postgres://lux@127.0.0.1:${port}/postgres`,
    max: 1,
  });
  // A connection that breaks while PostgreSQL starts is tried again below.
  pool.on("error", () => {});
  try {
    for (let attempt = 1; ; attempt++)
      try {
        await pool.query("CREATE DATABASE lux_test_ci_repository");
        return;
      } catch (error) {
        if (attempt === 150) throw error;
        await wait(200);
      }
  } finally {
    await pool.end();
  }
}

const run = (args, url) =>
  new Promise((done, fail) => {
    const child = spawn(
      process.execPath,
      ["--import", "./test/offline-openai.ts", ...args],
      {
        stdio: "inherit",
        env: { ...process.env, LUX_TEST_DATABASE_URL: url, DATABASE_URL: url },
      },
    );
    child.once("error", fail);
    child.once("close", (code) => done(code === 0));
  });

// A run sends these files to its sandbox.
execFileSync(process.execPath, ["scripts/build-native-browser.mjs"], {
  stdio: "inherit",
});
const port = await freePort();
const stop = startDatabase(port);
try {
  await createDatabase(port);
  const url = `postgres://lux@127.0.0.1:${port}/lux_test_ci_repository`;
  const passed = await Promise.all([
    run(["--test", "--test-concurrency=1", ...automationTests], url),
    run(["--test", "test/repository-investigation.test.ts"], url),
    run(["test/repository-finding-browser.ts"], url).then(
      async (found) => (await run(["test/docs-pictures.ts"], url)) && found,
    ),
    // One after the other. A fourth test at once slows the schedule timing
    // checks in enterprise-directory.ts below their limit.
    run(["test/connect-repository-browser.ts"], url).then(
      async (connected) =>
        (await run(["test/credits-first-browser.ts"], url)) && connected,
    ),
  ]);
  if (passed.includes(false)) process.exitCode = 1;
} finally {
  await stop();
}
