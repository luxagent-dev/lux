import { readFile, readdir } from "node:fs/promises";
import { database } from "../src/postgres.ts";
import { SCHEMA_VERSION } from "../src/schema.ts";
const pool = database();
try {
  const directory = new URL("../migrations/", import.meta.url);
  const files = (await readdir(directory))
    .filter((f) => /^\d+_.*\.sql$/.test(f))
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
    await pool.query(await readFile(new URL(file, directory), "utf8"));
  const version = Number(
    (
      await pool.query(
        "SELECT max(version)::int AS version FROM lux_migrations",
      )
    ).rows[0]?.version,
  );
  if (!Number.isInteger(version) || version < SCHEMA_VERSION)
    throw new Error("Database migration failed.");
} finally {
  await pool.end();
}
