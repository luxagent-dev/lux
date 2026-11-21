import type { RunState } from "../src/domain.ts";
import type { Store } from "./sqlite-store.ts";
import type { PostgresStore } from "../src/postgres.ts";

// Seed a saved presentation fixture without pretending a terminal run can transition.
// Control behavior is exercised through the API and guarded Store.update path.
export async function seedRunState(
  store: Store | PostgresStore,
  id: string,
  state: RunState,
) {
  const run = await store.get("run", id);
  const saved = {
    ...run,
    state,
    completedAt: ["completed", "stopped", "failed"].includes(state)
      ? new Date().toISOString()
      : undefined,
  };
  if ("db" in store)
    store.db
      .prepare("UPDATE records SET data=? WHERE kind='run' AND id=?")
      .run(JSON.stringify(saved), id);
  else
    await store.query(
      "UPDATE lux_records SET data=$3::jsonb WHERE owner=$1 AND kind='run' AND id=$2",
      [store.owner, id, JSON.stringify(saved)],
    );
  return store.get("run", id);
}
