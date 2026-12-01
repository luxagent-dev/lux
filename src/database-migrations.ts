import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SCHEMA_VERSION } from "./schema.ts";

export async function applyDatabaseMigrations(
  connection: {
    query(sql: string): Promise<{ rows: { version?: unknown }[] }>;
  },
  directory: string | URL,
) {
  const root = directory instanceof URL ? fileURLToPath(directory) : directory;
  const files = (await readdir(root))
    .filter((file) => /^\d+_.*\.sql$/.test(file))
    .sort();
  const versions = files.map((file) => Number(file.split("_", 1)[0]));
  if (
    versions.length !== SCHEMA_VERSION ||
    versions.some((version, index) => version !== index + 1)
  )
    throw new Error(
      `Expected migrations 1 through ${SCHEMA_VERSION}; found ${versions.join(", ") || "none"}.`,
    );
  for (const file of files)
    await connection.query(await readFile(join(root, file), "utf8"));
  const version = Number(
    (
      await connection.query(
        "SELECT max(version)::int AS version FROM lux_migrations",
      )
    ).rows[0]?.version,
  );
  if (!Number.isInteger(version) || version < SCHEMA_VERSION)
    throw new Error("Database migration failed.");
}
