import { spawn, execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pool } from "pg";
import { freePort } from "../scripts/local.ts";
import { migrate } from "../scripts/migrate.ts";

export async function performanceDatabase() {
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
