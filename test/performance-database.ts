import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn, execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pool } from "pg";
import { freePort } from "../scripts/local.ts";
import { migrate } from "../scripts/migrate.ts";

export async function performanceDatabase({
  isolation = "schema",
}: { isolation?: "schema" | "database" } = {}) {
  // CI already owns a disposable Podman PostgreSQL service. Isolate each app
  // in its own schema rather than requiring another server binary or process.
  if (process.env.LUX_TEST_DATABASE_URL) {
    const url = new URL(process.env.LUX_TEST_DATABASE_URL);
    assert.match(url.pathname, /^\/lux_test_[a-z0-9_]+$/);
    const schema = `performance_${randomUUID().replaceAll("-", "")}`;
    const admin = new Pool({ connectionString: url.toString(), max: 1 });
    const name = `lux_test_performance_${randomUUID().replaceAll("-", "")}`;
    if (isolation === "database") {
      await admin.query(`CREATE DATABASE ${name}`);
      url.pathname = `/${name}`;
      url.searchParams.delete("options");
    } else {
      await admin.query(`CREATE SCHEMA ${schema}`);
      url.searchParams.set("options", `-c search_path=${schema}`);
    }
    const pool = new Pool({ connectionString: url.toString(), max: 2 });
    const close = async () => {
      await pool.end();
      try {
        // Pool.end() can resolve while sockets are still closing. Ordinary
        // DROP waits for them instead of killing them and emitting errors.
        await admin.query(
          isolation === "database"
            ? `DROP DATABASE ${name}`
            : `DROP SCHEMA ${schema} CASCADE`,
        );
      } finally {
        await admin.end();
      }
    };
    try {
      await migrate(pool);
      return { url: url.toString(), pool, close };
    } catch (error) {
      await close();
      throw error;
    }
  }
  const directory = await mkdtemp(join(tmpdir(), "lux-performance-pg-"));
  const port = await freePort();
  try {
    execFileSync("postgres", ["--version"], { stdio: "ignore" });
    execFileSync(
      "initdb",
      ["-D", directory, "-A", "trust", "--no-locale", "-U", "lux_test"],
      { stdio: "ignore" },
    );
  } catch (cause) {
    await rm(directory, { recursive: true, force: true });
    throw cause;
  }
  const server = spawn(
    "postgres",
    [
      "-D",
      directory,
      "-h",
      "127.0.0.1",
      "-p",
      String(port),
      "-k",
      directory,
      "-c",
      "shared_buffers=16MB",
      "-c",
      "max_connections=15",
    ],
    { stdio: "ignore" },
  );
  let url = `postgres://lux_test@127.0.0.1:${port}/postgres`;
  let pool = new Pool({
    connectionString: url,
    max: 2,
    connectionTimeoutMillis: 1000,
  });
  const close = async () => {
    await pool.end();
    // Let pool clients finish closing before PostgreSQL exits.
    server.kill("SIGTERM");
    if (server.exitCode === null)
      await new Promise<void>((resolve) =>
        server.once("exit", () => resolve()),
      );
    await rm(directory, { recursive: true, force: true });
  };
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        await pool.query("SELECT 1");
        break;
      } catch (error) {
        if (attempt >= 50) throw error;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    await pool.query("CREATE DATABASE lux_test_performance");
    await pool.end();
    url = `postgres://lux_test@127.0.0.1:${port}/lux_test_performance`;
    pool = new Pool({
      connectionString: url,
      max: 2,
      connectionTimeoutMillis: 1000,
    });
    await migrate(pool);
    return { url, pool, close };
  } catch (error) {
    await close();
    throw error;
  }
}
