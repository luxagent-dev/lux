// Failures: an idle or checked-out socket dies and exits Node; failed rollback
// hides the original error; a broken connection is reused; writes are retried.
import test from "node:test";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { performanceDatabase } from "./performance-database.ts";

test(
  "database disconnects fail one operation and preserve process recovery",
  { timeout: 30000 },
  async () => {
    const db = await performanceDatabase();
    const results = [];
    try {
      await db.pool.query("CREATE TABLE lux_disconnect_probe(value text)");
      for (const mode of ["idle", "transaction", "rollback"]) {
        const child = fork(
          new URL("./fixtures/database-disconnect.ts", import.meta.url),
          [mode],
          {
            env: { ...process.env, DATABASE_URL: db.url },
            stdio: ["ignore", "pipe", "pipe", "ipc"],
          },
        );
        let stderr = "";
        child.stderr!.on("data", (data) => {
          stderr += data;
        });
        const exited = once(child, "exit");
        try {
          const [ready] = (await Promise.race([
            once(child, "message"),
            exited.then(([code, signal]) => {
              throw new Error(
                `${mode}: child exited before connecting (${signal ?? code}): ${stderr}`,
              );
            }),
          ])) as [{ pid: number }];
          await db.pool.query("SELECT pg_terminate_backend($1)", [ready.pid]);
          child.send("disconnected");
          const [code] = await exited;
          assert.equal(code, 0, `${mode}: ${stderr}`);
          assert.equal(
            (
              await db.pool.query(
                "SELECT count(*)::int n FROM lux_disconnect_probe",
              )
            ).rows[0].n,
            0,
          );
          results.push({
            mode,
            processSurvived: true,
            recovered: true,
            committedWrites: 0,
          });
        } finally {
          if (child.exitCode === null && child.signalCode === null) {
            child.kill();
            await exited;
          }
        }
      }
      await mkdir("test-results", { recursive: true });
      await writeFile(
        "test-results/database-disconnect.json",
        JSON.stringify(
          { command: "node --test test/database-disconnect.test.ts", results },
          null,
          2,
        ),
      );
    } finally {
      await db.close();
    }
  },
);
