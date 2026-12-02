import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile, chmod } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { parseArgs, parseEnv } from "node:util";
import { Pool } from "pg";
import { provisionRuntimeRole } from "../src/database-permissions.ts";
import { withDatabaseClient } from "../src/database-client.ts";

const { values } = parseArgs({
  options: {
    output: { type: "string" },
    role: { type: "string" },
    help: { type: "boolean" },
  },
});
if (values.help) {
  console.log(
    "Usage: node --env-file=.env scripts/provision-database.ts --output FILE [--role NAME]\nCreates a restricted runtime role in the existing dedicated Lux database. Saves only its runtime URL with file mode 600. Set LUX_MIGRATION_DATABASE_URL or the legacy DATABASE_URL to the migration owner first. Repeating the same command reuses the saved password. Import LUX_RUNTIME_DATABASE_URL from that file into the app environment after setup succeeds.",
  );
} else {
  if (!values.output)
    throw new Error(
      "Provide --output for the private runtime configuration file.",
    );
  const migration =
    process.env.LUX_MIGRATION_DATABASE_URL || process.env.DATABASE_URL;
  if (!migration)
    throw new Error(
      "Set migration database credentials before provisioning a runtime role.",
    );
  const owner = new URL(migration);
  const role =
    values.role ||
    `lux_runtime_${createHash("sha256")
      .update(owner.hostname + owner.pathname)
      .digest("hex")
      .slice(0, 12)}`;
  const path = resolve(values.output);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const runtime = new URL(migration);
  runtime.username = role;
  runtime.password = randomBytes(32).toString("hex");
  try {
    // Save the password first, so a failed setup or simultaneous rerun can safely
    // reuse it. Never overwrite a pre-existing private configuration file.
    await writeFile(
      path,
      `LUX_RUNTIME_DATABASE_URL=${JSON.stringify(runtime.toString())}\n`,
      { flag: "wx", mode: 0o600 },
    );
  } catch (error) {
    if ((error as { code?: string }).code !== "EEXIST") throw error;
  }
  const saved = parseEnv(await readFile(path, "utf8"));
  if (!saved.LUX_RUNTIME_DATABASE_URL)
    throw new Error("The output file has no runtime database URL.");
  const url = new URL(saved.LUX_RUNTIME_DATABASE_URL);
  if (
    url.username !== role ||
    url.hostname !== owner.hostname ||
    url.port !== owner.port ||
    url.pathname !== owner.pathname
  )
    throw new Error(
      "The output file belongs to a different database or runtime role.",
    );
  await chmod(path, 0o600);
  const pool = new Pool({
    connectionString: migration,
    max: 1,
    connectionTimeoutMillis: 10000,
    statement_timeout: 10000,
  });
  pool.on("error", () => {});
  try {
    await withDatabaseClient(pool, (client) =>
      provisionRuntimeRole(client, {
        name: role,
        password: decodeURIComponent(url.password),
      }),
    );
    console.log(
      `Runtime database role is ready. Private configuration: ${path}`,
    );
  } finally {
    await pool.end();
  }
}
