import assert from "node:assert/strict";
import type { Pool } from "pg";

// Checks how a credential records its last use. Every request is still
// checked, but the row is written at most once a minute: frequent polling must
// not turn each read into a database write, and must not skip revocation.
export async function checkLastUsed(
  pool: Pool,
  table: "lux_customer_tokens" | "lux_agent_connections",
  id: string,
  use: () => Promise<unknown>,
) {
  const row = async () =>
    (
      await pool.query(
        `SELECT xmin::text AS version,last_used_at FROM ${table} WHERE id=$1`,
        [id],
      )
    ).rows[0] as { version: string; last_used_at: Date | null };
  await pool.query(`UPDATE ${table} SET last_used_at=NULL WHERE id=$1`, [id]);
  await use();
  const first = await row();
  assert(first.last_used_at, "The first use records when it happened");
  await use();
  assert.deepEqual(
    await row(),
    first,
    "A repeat use within a minute does not write the row",
  );
  await pool.query(
    `UPDATE ${table} SET last_used_at=now()-interval '2 minutes' WHERE id=$1`,
    [id],
  );
  const stale = (await row()).last_used_at!;
  await use();
  assert(
    (await row()).last_used_at! > stale,
    "A use after a minute records the new time",
  );
  await pool.query(`UPDATE ${table} SET revoked_at=now() WHERE id=$1`, [id]);
  await assert.rejects(use(), "A recent use does not skip revocation");
}
