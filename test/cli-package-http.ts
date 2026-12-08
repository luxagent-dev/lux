import assert from "node:assert/strict";
import { test } from "node:test";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { PostgresStore } from "../src/postgres.ts";
import { createToken } from "../src/customer-access.ts";
import { createHostedHTTPFixture } from "./hosted-http-fixture.ts";

const run = promisify(execFile);

// Install the published lux package the way npm does, outside this checkout so
// nothing resolves from the repository, and use it against a real Lux server.
test("the published lux command signs in to a server and uses it", async () => {
  await run(process.execPath, ["scripts/build-cli.mjs"]);
  const root = await mkdtemp(join(tmpdir(), "lux-cli-package-"));
  const fixture = await createHostedHTTPFixture();
  const transcript: { command: string; exit: number; output: unknown }[] = [];
  try {
    const { stdout: tarball } = await run("npm", [
      "pack",
      "./dist/cli",
      "--pack-destination",
      root,
      "--silent",
    ]);
    await run("tar", ["-xzf", join(root, tarball.trim()), "-C", root]);
    const pkg = join(root, "package");
    const manifest = JSON.parse(
      await readFile(join(pkg, "package.json"), "utf8"),
    );
    assert.equal(manifest.name, "luxagent");
    assert.equal(manifest.bin.lux, "lux.mjs");
    await stat(join(pkg, "native-browser-server.mjs"));
    assert.match(
      await readFile(join(pkg, "lux.mjs"), "utf8"),
      /^#!\/usr\/bin\/env node\n/,
    );

    // The test transport answers Clerk lookups for user_token_journey_* users.
    const owner = `clerk:user_token_journey_${randomUUID()}`;
    const { token } = await createToken(
      new PostgresStore(owner, fixture.pool),
      {
        name: "CLI package",
        scopes: ["read", "write", "run", "credentials", "cleanup"],
        expiresInDays: 1,
      },
    );
    const config = join(root, "config");
    const lux = (
      args: string[],
      {
        input = "",
        env = {},
      }: { input?: string; env?: Record<string, string> } = {},
    ) =>
      new Promise<{ exit: number; stdout: string; stderr: string }>(
        (resolve, reject) => {
          const child = spawn(
            process.execPath,
            [join(pkg, manifest.bin.lux), ...args],
            {
              cwd: root,
              env: {
                NODE_ENV: "production",
                PATH: process.env.PATH,
                HOME: root,
                XDG_CONFIG_HOME: config,
                ...env,
              },
            },
          );
          let stdout = "",
            stderr = "";
          child.stdout.on("data", (chunk) => (stdout += chunk));
          child.stderr.on("data", (chunk) => (stderr += chunk));
          child.on("error", reject);
          child.on("close", (exit) => {
            const output = stdout.trim()
              ? JSON.parse(stdout)
              : stderr.trim().replaceAll(token, "<token>");
            transcript.push({
              command: `lux ${args.join(" ")}`,
              exit: exit ?? 1,
              output,
            });
            resolve({ exit: exit ?? 1, stdout, stderr });
          });
          child.stdin.end(input);
        },
      );

    const signedOut = await lux(["agents"]);
    assert.equal(signedOut.exit, 1);
    assert.match(signedOut.stderr, /Run lux login <server address>/);

    const unknown = await lux(["login", fixture.origin], {
      input: `lux_${"x".repeat(43)}\n`,
    });
    assert.equal(unknown.exit, 1);
    assert.match(unknown.stderr, /didn't accept that token/);
    await assert.rejects(stat(join(config, "lux", "server.json")));

    const signedIn = await lux(["login", fixture.origin], {
      input: `${token}\n`,
    });
    assert.equal(signedIn.exit, 0, signedIn.stderr);
    assert.deepEqual(JSON.parse(signedIn.stdout), {
      server: fixture.origin,
      signedIn: true,
    });
    const saved = await stat(join(config, "lux", "server.json"));
    assert.equal(saved.mode & 0o777, 0o600);

    const project = await lux([
      "POST",
      "/projects",
      "--data",
      JSON.stringify({ name: "Shop", origin: "https://shop.example" }),
    ]);
    assert.equal(project.exit, 0, project.stderr);
    const { id: projectId } = JSON.parse(project.stdout);
    const projects = await lux(["GET", "/projects"]);
    assert.equal(projects.exit, 0, projects.stderr);
    assert.ok(
      JSON.parse(projects.stdout).some(
        (item: { id: string }) => item.id === projectId,
      ),
    );

    // A token in the environment wins over the saved sign-in.
    const override = await lux(["agents"], {
      env: { LUX_API_TOKEN: `lux_${"y".repeat(43)}`, LUX_URL: fixture.origin },
    });
    assert.equal(override.exit, 1);
    assert.match(override.stderr, /HTTP 401/);

    const signedOff = await lux(["logout"]);
    assert.equal(signedOff.exit, 0, signedOff.stderr);
    assert.equal(JSON.parse(signedOff.stdout).signedIn, false);
    await assert.rejects(stat(join(config, "lux", "server.json")));
    assert.equal((await lux(["agents"])).exit, 1);
  } finally {
    await fixture.close();
    await rm(root, { recursive: true, force: true });
    await mkdir("test-results/cli-package", { recursive: true });
    await writeFile(
      "test-results/cli-package/transcript.json",
      JSON.stringify(transcript, null, 2),
    );
  }
});
