import type { RunState } from "../src/domain.ts";
import type { Store } from "./sqlite-store.ts";

// Seed a saved presentation fixture without pretending a terminal run can transition.
// Control behavior is exercised through the API and guarded Store.update path.
export function seedRunState(store: Store, id: string, state: RunState) {
  const run = store.get("run", id);
  const saved = {
    ...run,
    state,
    completedAt: ["completed", "stopped", "failed"].includes(state)
      ? new Date().toISOString()
      : undefined,
  };
  store.db
    .prepare("UPDATE records SET data=? WHERE kind='run' AND id=?")
    .run(JSON.stringify(saved), id);
  return store.get("run", id);
}
