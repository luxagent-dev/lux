import { operationalTelemetry } from "../src/observability.ts";
import { operationalLogs } from "../src/operational-logs.ts";
import { operatorLogsStatus } from "../src/operator-logs.ts";
import { missingServices } from "../src/hosted-runs.ts";

const mode = process.argv[2];
const major = Number(process.versions.node.split(".")[0]);
const localMissing = [
  "NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY",
  "CLERK_SECRET_KEY",
  "CLERK_WEBHOOK_SIGNING_SECRET",
].filter((name) => !process.env[name]);
const hostedMissing = missingServices();
let testDatabaseReady = false;
try {
  testDatabaseReady = Boolean(
    process.env.LUX_TEST_DATABASE_URL &&
    /^\/lux_test_[a-z0-9_]+$/.test(
      new URL(process.env.LUX_TEST_DATABASE_URL).pathname,
    ),
  );
} catch {
  // The optional check is skipped when unavailable.
}
const machineLimit = Number(process.env.LUX_MAX_MACHINES || 10);
const minuteLimit = Number(process.env.LUX_MONTHLY_MINUTES || 10000);
const limitsValid =
  Number.isInteger(machineLimit) &&
  machineLimit > 0 &&
  machineLimit <= 100 &&
  Number.isInteger(minuteLimit) &&
  minuteLimit > 0;

console.log(
  `Node.js ${process.versions.node}: ${major >= 24 ? "ready" : "Node.js 24 or later is required"}`,
);
console.log(
  testDatabaseReady
    ? "Hosted test database: ready"
    : "Hosted test database: set LUX_TEST_DATABASE_URL to a disposable lux_test_* database",
);
console.log(
  localMissing.length
    ? `Local run missing: ${localMissing.join(", ")}`
    : "Local sign-in settings: present. Run bun run start:local to check local services.",
);
console.log(
  hostedMissing.length
    ? `Hosted run missing: ${hostedMissing.join(", ")}`
    : "Hosted run settings: ready",
);
console.log(
  limitsValid
    ? `Cost limits: ${machineLimit} machines, ${minuteLimit} monthly minutes`
    : "Cost limits: invalid. Use 1 to 100 machines and a positive whole number of monthly minutes.",
);

console.log(`Operational telemetry: ${operationalTelemetry().status().state}`);
console.log(`Operational logs: ${operationalLogs().status().state}`);
console.log(
  `Owner log search: ${operatorLogsStatus().searchConfigured ? "configured" : "set AXIOM_QUERY_TOKEN for API searches; use Axiom for browser searches"}`,
);
console.log(
  `External cron heartbeat: ${process.env.LUX_CRON_HEARTBEAT_URL ? "configured" : "disabled"}`,
);
console.log(
  `Backlog failure alerts: ${process.env.LUX_CRON_FAILURE_URL ? "configured" : "disabled"}`,
);

if (
  operationalTelemetry().status().state === "invalid" ||
  operationalLogs().status().state === "invalid" ||
  major < 24 ||
  !limitsValid ||
  (mode === "--verify" && !testDatabaseReady) ||
  (mode === "--local" && localMissing.length) ||
  (mode === "--hosted" && hostedMissing.length)
)
  process.exitCode = 1;
