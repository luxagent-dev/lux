// Test launcher only: exclude dependency loading from the short fixture lease.
// Production still receives an absolute expiry and starts src/worker.ts directly.
import "../src/worker-lifecycle.ts";
import "../src/operational-logs.ts";
import "../src/runner.ts";
import "../src/remote.ts";
import "../src/run-limits.ts";
import assert from "node:assert/strict";

const lifetime = Number(process.env.LUX_TEST_WORKER_LIFETIME_MS);
assert(Number.isFinite(lifetime) && lifetime > 0 && lifetime <= 180000);
process.env.LUX_EXPIRES_AT = String(Date.now() + lifetime);
await import("../src/worker.ts");
