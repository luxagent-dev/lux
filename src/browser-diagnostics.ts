import { browserDiagnosticSchema } from "./browser-diagnostic-inputs.ts";
import { ensure } from "./domain.ts";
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

// Someone who cannot sign in has no account to report from. Anyone can send
// these, so they never open the database, count against a small budget in each
// process, and stay warnings: a forged report cannot look like an outage.
const SIGNED_OUT_PER_MINUTE = 10;
let windowStart = 0;
let windowCount = 0;
export function receiveSignedOutBrowserDiagnostic(raw: unknown) {
  const report = browserDiagnosticSchema.parse(raw);
  const now = Date.now();
  if (now - windowStart >= 60000) {
    windowStart = now;
    windowCount = 0;
  }
  ensure(
    windowCount < SIGNED_OUT_PER_MINUTE,
    "Too many error reports. Try again later.",
    429,
  );
  windowCount++;
  const before = operationalLogs().status().accepted;
  withLogContext({ service: "lux-browser" }, () =>
    operationalLogs().emit("warn", "Browser error while signed out", report),
  );
  return { accepted: operationalLogs().status().accepted > before };
}
