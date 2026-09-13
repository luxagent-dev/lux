import { readFile, readdir } from "node:fs/promises";
import { database } from "../src/postgres.ts";
const pool = database();
try {
  const directory = new URL("../migrations/", import.meta.url);
  for (const file of (await readdir(directory))
    .filter((f) => /^\d+_.*\.sql$/.test(f))
    .sort())
    await pool.query(await readFile(new URL(file, directory), "utf8"));
} finally {
  await pool.end();
}
