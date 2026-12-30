// Failures: opening a bug or a run downloads every past run that found or
// checked the bug in full; the smaller read loses a field, so a resolution,
// check, second check or tester role changes; a run without the optional fields
// breaks; another account's runs count.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { performanceDatabase } from "./performance-database.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { findingReport } from "../src/finding-report.ts";
import { findingResolutions } from "../src/fix-check.ts";
import type { Run } from "../src/domain.ts";

test(
  "a recurring bug reads only what its history needs",
  { timeout: 120000 },
  async () => {
    const db = await performanceDatabase();
    process.env.DATABASE_URL = db.url;
    const pool = database();
    const owner = `clerk:user_${randomUUID()}`;
    const store = new PostgresStore(owner, pool);
    const day = (count: number) =>
      new Date(Date.UTC(2026, 0, count)).toISOString();
    const origin = "https://github.com/acme/shop";
    const projectId = randomUUID(),
      rootId = randomUUID();
    const save = async (
      kind: string,
      data: Record<string, unknown>,
      recordOwner = owner,
    ) => {
      const record = { id: randomUUID(), ...data };
      await pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,$2,$3,$4)",
        [recordOwner, kind, record.id, record],
      );
      return record.id;
    };
    const run = (data: Record<string, unknown> = {}, recordOwner = owner) =>
      save(
        "run",
        {
          createdAt: day(1),
          state: "completed",
          vanillaResult: "x".repeat(8000),
          snapshot: {
            project: { id: projectId },
            agent: { role: "Shopper", task: "y".repeat(2000) },
          },
          ...data,
        },
        recordOwner,
      );
    const found = async (data: Record<string, unknown> = {}) =>
      save("finding", {
        runId: await run(),
        projectId,
        createdAt: day(1),
        title: "Checkout fails",
        severity: "high",
        surface: `${origin}/blob/main/checkout.ts`,
        expected: "Paid",
        actual: "Error",
        steps: "Pay",
        basis: "Public page",
        evidenceIds: [],
        status: "duplicate",
        duplicateOf: rootId,
        ...data,
      });
    const check = (
      data: Record<string, unknown>,
      kind = "nativeCheck",
      recordOwner = owner,
    ) =>
      run(
        {
          [kind]: { findingId: rootId, steps: "z".repeat(4000) },
          ...data,
        },
        recordOwner,
      );
    const result = (status: string, observedAt?: string) => ({
      fixResult: { status, evidenceId: randomUUID(), observedAt },
    });
    const bug = async () => {
      const history = await store.findingHistory(projectId, [rootId]);
      return findingResolutions(history.findings, history.runs).find(
        (finding) => finding.id === rootId,
      )!;
    };
    try {
      await save("project", { id: projectId, createdAt: day(1) });
      await found({ id: rootId, status: "confirmed", duplicateOf: undefined });
      assert.equal((await bug()).resolution, "open");

      const failing = await check(result("still_failing", day(3)));
      let current = await bug();
      assert.equal(current.resolution, "still_failing");
      assert.equal(current.verificationRunId, failing);
      assert.equal(current.verifiedAt, day(3));

      // A check without an observation time counts from its last update.
      const fixed = await check(
        { createdAt: day(2), updatedAt: day(5), ...result("fixed") },
        "fixCheck",
      );
      // None of these decides the bug's state.
      await check({ state: "running", createdAt: day(4) });
      await check({ uncertainWrite: true, ...result("still_failing", day(9)) });
      await check(
        result("still_failing", day(9)),
        "nativeCheck",
        "clerk:user_other",
      );
      await run({ snapshot: undefined, state: "failed" });
      current = await bug();
      assert.equal(current.resolution, "fixed");
      assert.equal(current.fixedAt, day(5));

      const latest = await found({ createdAt: day(8) });
      current = await bug();
      assert.equal(current.resolution, "still_failing");
      assert.equal(current.latestOccurrenceId, latest);
      assert.equal(current.occurrenceCount, 2);
      assert(fixed !== failing);

      for (let index = 0; index < 100; index++) await found();
      let bytes = 0;
      const query = store.query.bind(store);
      store.query = async (...args: Parameters<typeof query>) => {
        const saved = await query(...args);
        if (args[0].includes("kind='run'"))
          bytes += JSON.stringify(saved.rows).length;
        return saved;
      };
      const report = await findingReport(store, rootId);
      assert.equal(report.finding.title, "Checkout fails");
      assert(bytes > 1000, "the run history was measured");
      assert(bytes < 100000, `Opening the bug read ${bytes} bytes of runs`);

      const tester = {
        id: randomUUID(),
        phase: "explore",
        snapshot: { project: { id: projectId, origin } },
      } as unknown as Run;
      await save("run", tester as unknown as Record<string, unknown>);
      const known = await store.knownFindings(tester.id, {
        findingId: rootId,
      });
      assert.equal(known.findings[0]?.role, "Shopper");
      assert.equal(known.findings[0]?.resolution, "still_failing");
      assert.equal(known.findings[0]?.occurrenceCount, 102);
    } finally {
      await pool.end();
      await db.close();
    }
  },
);
