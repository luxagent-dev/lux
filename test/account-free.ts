// Whether other work in the account can start. Ask while an outside service
// answers. Work that holds the account for that answer keeps it, so this gives up
// after a second. Work that is just saving something lets go sooner.
import { setTimeout as pause } from "node:timers/promises";
import type { Pool } from "pg";

export async function accountFree(pool: Pool, owner: string) {
  const end = Date.now() + 1000;
  for (;;) {
    const { rows } = await pool.query(
      "SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS free",
      [owner],
    );
    if (rows[0].free) return true;
    if (Date.now() > end) return false;
    await pause(10);
  }
}
