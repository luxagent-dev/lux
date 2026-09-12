import { readFile } from "node:fs/promises";
import { database } from "../src/postgres.ts";
const pool = database();
try {
  await pool.query(
    await readFile(
      new URL("../migrations/001_hosted.sql", import.meta.url),
      "utf8",
    ),
  );
} finally {
  await pool.end();
}
