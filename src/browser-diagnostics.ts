import { browserDiagnosticSchema } from "./browser-diagnostic-inputs.ts";
import { admitOperationalUsage } from "./operator-logs.ts";
import { operationalLogs, withLogContext } from "./operational-logs.ts";
import { requireAccountNotDeleted } from "./account-status.ts";
import type { PostgresStore } from "./postgres.ts";

export async function receiveBrowserDiagnostic(
  raw: unknown,
  store: PostgresStore,
) {
  const report = browserDiagnosticSchema.parse(raw);
  await requireAccountNotDeleted(store);
  // Reuse database-backed admission: these budgets cover all tabs and replicas.
  // Even authenticated report floods cannot create an unbounded log stream.
  await admitOperationalUsage(store, `browser-logs:${store.owner}`, 1, 20, 200);
  await admitOperationalUsage(store, "browser-logs", 1, 120, 10000);
  const before = operationalLogs().status().accepted;
  withLogContext({ owner: store.owner, service: "lux-browser" }, () =>
    operationalLogs().emit("error", "Browser error", report),
  );
  return { accepted: operationalLogs().status().accepted > before };
}
