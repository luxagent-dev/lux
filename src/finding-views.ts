import * as z from "zod";
import { ensure } from "./domain.ts";
import type { PostgresStore } from "./postgres.ts";
import { findingViewInputSchema } from "./finding-view-inputs.ts";

export async function findingViews(store: PostgresStore, reader: string) {
  return (
    await store.query(
      "SELECT id,name,query FROM lux_finding_views WHERE owner=$1 AND user_id=$2 ORDER BY lower(name),id",
      [store.owner, reader],
    )
  ).rows;
}
// Absent + save -> saved; saved + same ID save -> replaced atomically;
// saved + delete -> absent. Duplicate names reject; repeated delete succeeds.
// Personal views are scoped to both workspace and reader, including for agents.
export async function saveFindingView(
  store: PostgresStore,
  reader: string,
  id: string,
  raw: unknown,
) {
  z.string().uuid().parse(id);
  const input = findingViewInputSchema.parse(raw);
  return store.transaction(async () => {
    const existing = await store.query(
      "SELECT id,name FROM lux_finding_views WHERE owner=$1 AND user_id=$2",
      [store.owner, reader],
    );
    ensure(
      existing.rows.length < 50 || existing.rows.some((row) => row.id === id),
      "Delete a saved view before adding another. You can keep up to 50.",
      409,
    );
    ensure(
      !existing.rows.some(
        (row) =>
          row.id !== id && row.name.toLowerCase() === input.name.toLowerCase(),
      ),
      "A view with this name already exists.",
      409,
    );
    for (const id of new Set([
      ...(input.query.projectId ? [input.query.projectId] : []),
      ...(input.query.projectIds ?? []),
    ]))
      await store.get("project", id);
    const result = await store.query(
      `INSERT INTO lux_finding_views(owner,user_id,id,name,query) VALUES($1,$2,$3,$4,$5)
       ON CONFLICT(owner,user_id,id) DO UPDATE SET name=EXCLUDED.name,query=EXCLUDED.query,updated_at=now()
       RETURNING id,name,query`,
      [store.owner, reader, id, input.name, input.query],
    );
    return result.rows[0];
  });
}
export async function deleteFindingView(
  store: PostgresStore,
  reader: string,
  id: string,
) {
  await store.query(
    "DELETE FROM lux_finding_views WHERE owner=$1 AND user_id=$2 AND id=$3",
    [store.owner, reader, z.string().uuid().parse(id)],
  );
  return { deleted: true };
}
