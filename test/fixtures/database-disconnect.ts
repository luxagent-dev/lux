import assert from "node:assert/strict";
import { once } from "node:events";
import { database, PostgresStore } from "../../src/postgres.ts";

const pool = database();
const store = new PostgresStore("disconnect-fixture", pool);
const mode = process.argv[2];
let callbacks = 0;
const disconnect = async () => {
  const message = once(process, "message");
  const pid = (await store.query("SELECT pg_backend_pid() pid")).rows[0].pid;
  process.send!({ pid });
  await message;
  // Let the socket deliver its asynchronous error before the next query.
  await new Promise((resolve) => setTimeout(resolve, 50));
};
try {
  if (mode === "idle") await disconnect();
  else {
    const original = new Error("Original operation failure");
    await assert.rejects(
      store.transaction(async () => {
        callbacks++;
        await store.query(
          "INSERT INTO lux_disconnect_probe VALUES('uncommitted')",
        );
        await disconnect();
        if (mode === "rollback") throw original;
      }),
      mode === "rollback"
        ? (error: unknown) => error === original
        : /connection|terminated|query/i,
    );
    assert.equal(callbacks, 1, "The failed transaction must not be replayed");
  }
  assert.equal((await pool.query("SELECT 42 AS answer")).rows[0].answer, 42);
} finally {
  await pool.end();
  process.disconnect!();
}
