import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile, chmod } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { parseArgs, parseEnv } from "node:util";
import { Pool } from "pg";
import {
  directDatabaseUrl,
  provisionBackupRole,
  provisionRuntimeRole,
} from "../src/database-permissions.ts";
import { withDatabaseClient } from "../src/database-client.ts";

const { values } = parseArgs({
  options: {
    output: { type: "string" },
    role: { type: "string" },
    backup: { type: "boolean" },
    help: { type: "boolean" },
  },
});
if (values.help) {
  console.log(
    "Usage: node --env-file=.env scripts/provision-database.ts --output FILE [--role NAME] [--backup]\nCreates a restricted runtime role in the existing dedicated Lux database. Saves only its runtime URL with file mode 600. Set LUX_MIGRATION_DATABASE_URL or the legacy DATABASE_URL to the migration owner first. Repeating the same command reuses the saved password. Import LUX_RUNTIME_DATABASE_URL from that file into the app environment after setup succeeds.\nWith --backup, creates the read-only lux_backup role instead and saves LUX_BACKUP_DATABASE_URL, using Neon's direct host. Save that value as the LUX_BACKUP_DATABASE_URL GitHub secret for the weekly backup.",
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
      "Set LUX_MIGRATION_DATABASE_URL to the migration owner's URL before provisioning a database role.",
    );
  const owner = new URL(
    values.backup ? directDatabaseUrl(migration) : migration,
  );
  if (
    ["host", "hostaddr", "port", "dbname"].some((key) =>
      owner.searchParams.has(key),
    )
  )
    throw new Error(
      "Put the migration database host, port and database name in the URL itself, not in query parameters.",
    );
  const connectionOptions = new Set([
    "ssl",
    "sslmode",
    "sslrootcert",
    "sslnegotiation",
    "channel_binding",
    // These pg options are not supported by the pg_dump connection URI.
    ...(values.backup ? [] : ["uselibpqcompat", "enableChannelBinding"]),
  ]);
  const variable = values.backup
    ? "LUX_BACKUP_DATABASE_URL"
    : "LUX_RUNTIME_DATABASE_URL";
  const role =
    values.role ||
    (values.backup ? "lux_backup" : undefined) ||
    `lux_runtime_${createHash("sha256")
      .update(owner.hostname + owner.pathname)
      .digest("hex")
      .slice(0, 12)}`;
  const path = resolve(values.output);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const runtime = new URL(owner);
  runtime.hash = "";
  runtime.search = "";
  for (const [key, value] of owner.searchParams)
    if (connectionOptions.has(key)) runtime.searchParams.append(key, value);
  // pg enables TLS when a client certificate or key is supplied, even without
  // sslmode. Keep TLS enabled without handing off the owner's client identity.
  if (
    !runtime.searchParams.get("sslmode") &&
    (owner.searchParams.get("sslcert") || owner.searchParams.get("sslkey"))
  )
    runtime.searchParams.set("sslmode", "verify-full");
  // libpq expects percent escapes in connection URIs, including for spaces.
  runtime.search = runtime.search.replaceAll("+", "%20");
  runtime.username = role;
  runtime.password = randomBytes(32).toString("hex");
  try {
    // Save the password first, so a failed setup or simultaneous rerun can safely
    // reuse it. Never overwrite a pre-existing private configuration file.
    await writeFile(
      path,
      `${variable}=${JSON.stringify(runtime.toString())}\n`,
      { flag: "wx", mode: 0o600 },
    );
  } catch (error) {
    if ((error as { code?: string }).code !== "EEXIST") throw error;
  }
  const saved = parseEnv(await readFile(path, "utf8"));
  const savedUrl = saved[variable];
  if (!savedUrl) throw new Error(`The output file has no ${variable}.`);
  const url = new URL(savedUrl);
  if (
    url.username !== role ||
    url.hostname !== owner.hostname ||
    url.port !== owner.port ||
    url.pathname !== owner.pathname
  )
    throw new Error("The output file belongs to a different database or role.");
  if (
    url.hash ||
    [...url.searchParams.keys()].some((key) => !connectionOptions.has(key))
  )
    throw new Error(
      "The output file has unsupported URL options. Use a fresh output file and replace the old restricted configuration.",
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
      (values.backup ? provisionBackupRole : provisionRuntimeRole)(client, {
        name: role,
        password: decodeURIComponent(url.password),
      }),
    );
    console.log(
      `${values.backup ? "Backup" : "Runtime"} database role is ready. Private configuration: ${path}`,
    );
  } finally {
    await pool.end();
  }
}
