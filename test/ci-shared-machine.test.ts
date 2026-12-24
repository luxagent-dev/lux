// Failures: Lux starts beside another project's job that holds the shared
// machine; Lux waits forever; Lux keeps the machine after its work ends; the
// keeper releases before the next Lux job starts; a machine without the shared
// slot blocks Lux; the release cannot tell when it got the machine. Memory: Lux
// starts while the Mac is critically short of memory; it gives the machine away
// while it waits; it waits forever; an old or missing report blocks it.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { setTimeout } from "node:timers/promises";

const linux = process.platform === "linux";
const script = resolve("scripts/ci-shared-machine.sh");

const free = (lock: string) =>
  spawnSync("flock", ["-n", "-x", lock, "true"]).status === 0;

async function until(check: () => boolean, seconds: number) {
  for (let i = 0; i < seconds * 10; i++) {
    if (check()) return true;
    await setTimeout(100);
  }
  return check();
}

test(
  "Lux waits for the shared machine and keeps it only while its work runs",
  { skip: !linux && "The shared CI machine runs Linux." },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "lux-shared-machine-"));
    const lock = join(root, "build.lock");
    const output = join(root, "output");
    const line = join(root, "line");
    const marker = `lux-shared-machine-work-${process.pid}`;
    await writeFile(lock, "");
    await writeFile(output, "");
    const env = {
      ...process.env,
      LUX_CI_MACHINE_LOCK: lock,
      LUX_CI_MACHINE_USERS: userInfo().username,
      LUX_CI_MACHINE_WORK: marker,
      LUX_CI_MACHINE_GRACE_SECONDS: "1",
      LUX_CI_MACHINE_HOLD_SECONDS: "60",
      LUX_CI_MACHINE_WAIT_SECONDS: "30",
      LUX_CI_MACHINE_LINE: line,
      GITHUB_OUTPUT: output,
    };
    const children: ReturnType<typeof spawn>[] = [];
    const stop = (child: ReturnType<typeof spawn>) => {
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {
        // It already exited.
      }
    };
    const start = (command: string, args: string[], extra = {}) => {
      // Its own process group, so stopping it also stops what it started.
      const child = spawn(command, args, {
        env: { ...env, ...extra },
        stdio: "ignore",
        detached: true,
      });
      children.push(child);
      return child;
    };
    try {
      // Another project's job holds the machine.
      const other = start("flock", ["-o", "-x", lock, "sleep", "30"]);
      assert(await until(() => !free(lock), 5));
      const admit = start("bash", [script]);
      let admitted: number | null | undefined;
      admit.on("exit", (code) => (admitted = code));
      await setTimeout(1500);
      assert.equal(
        admitted,
        undefined,
        "Lux must wait while the machine is held.",
      );
      // Lux work starts during the wait and runs past admission.
      const work = start("bash", ["-c", `exec -a ${marker} sleep 30`]);
      stop(other);
      assert(await until(() => admitted !== undefined, 10));
      assert.equal(admitted, 0, "Lux must take the machine.");
      assert.match(
        await readFile(output, "utf8"),
        /^admitted_at=\d{4}-\d\d-\d\dT[\d:.]+Z$/m,
      );
      await setTimeout(2000);
      assert.equal(free(lock), false, "Lux keeps the machine while it works.");
      stop(work);
      assert(await until(() => free(lock), 5), "Lux releases idle machines.");

      // A held machine past the wait limit fails clearly.
      const held = start("flock", ["-o", "-x", lock, "sleep", "30"]);
      assert(await until(() => !free(lock), 5));
      const timedOut = spawnSync("bash", [script], {
        env: { ...env, LUX_CI_MACHINE_WAIT_SECONDS: "1" },
        encoding: "utf8",
      });
      assert.notEqual(timedOut.status, 0);
      assert.match(timedOut.stdout + timedOut.stderr, /still busy/);
      stop(held);
      assert(await until(() => free(lock), 5));

      // Work that never ends cannot keep the machine past the hard limit.
      const endless = start("bash", ["-c", `exec -a ${marker} sleep 30`]);
      const capped = spawnSync("bash", [script], {
        env: { ...env, LUX_CI_MACHINE_HOLD_SECONDS: "3" },
        encoding: "utf8",
      });
      assert.equal(capped.status, 0);
      assert.equal(free(lock), false);
      assert(await until(() => free(lock), 8), "The hard limit releases it.");
      stop(endless);

      // Lux keeps the machine but starts nothing while the Mac is critically
      // short of memory, then starts once it recovers.
      await writeFile(line, "hold\njob example 20\n");
      const short = start("bash", [script]);
      let recovered: number | null | undefined;
      short.on("exit", (code) => (recovered = code));
      assert(await until(() => !free(lock), 5));
      await setTimeout(1500);
      assert.equal(recovered, undefined, "Lux must wait for memory.");
      assert.equal(free(lock), false, "Lux keeps its turn while it waits.");
      await writeFile(line, "go\n");
      assert(await until(() => recovered !== undefined, 8));
      assert.equal(recovered, 0);
      assert(await until(() => free(lock), 5));

      // The wait is limited, and a report that is no longer updated is ignored.
      const started = Date.now();
      await writeFile(line, "hold\n");
      const limited = spawnSync("bash", [script], {
        env: { ...env, LUX_CI_MACHINE_MEMORY_SECONDS: "2" },
        encoding: "utf8",
      });
      assert.equal(limited.status, 0);
      assert.match(limited.stdout, /Still short of memory/);
      assert(Date.now() - started >= 2000);
      assert(await until(() => free(lock), 5));
      const old = new Date(Date.now() - 600_000);
      await utimes(line, old, old);
      const stale = spawnSync("bash", [script], { env, encoding: "utf8" });
      assert.equal(stale.status, 0);
      assert.doesNotMatch(stale.stdout, /short of memory/);
      assert(await until(() => free(lock), 5));

      // A machine without the shared slot does not block Lux.
      await writeFile(output, "");
      const none = spawnSync("bash", [script], {
        env: { ...env, LUX_CI_MACHINE_LOCK: join(root, "missing.lock") },
        encoding: "utf8",
      });
      assert.equal(none.status, 0);
      assert.match(await readFile(output, "utf8"), /^admitted_at=/m);
    } finally {
      children.forEach(stop);
      await rm(root, { recursive: true, force: true });
    }
  },
);
