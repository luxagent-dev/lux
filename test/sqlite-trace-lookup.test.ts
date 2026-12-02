// Failures: source deduplication reads every prior payload, crosses runs,
// returns a summary instead of the original body, or loses fragment integrity.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/sqlite-store.ts";

test("SQLite trace deduplication reads only its matching evidence", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "lux-trace-lookup-"));
  const store = new Store(directory);
  try {
    for (let index = 0; index < 100; index++)
      store.insert("evidence", {
        runId: "run",
        phase: "explore",
        kind: "trace",
        contextId: "run",
        action: {},
        observation: { body: "x".repeat(30000) },
      });
    const original = store.forRun.bind(store);
    let loaded = 0;
    t.mock.method(store, "forRun", (...args: Parameters<Store["forRun"]>) => {
      const rows = original(...args);
      loaded += rows.length;
      return rows;
    });
    const evidence = {
      runId: "run",
      phase: "explore" as const,
      kind: "trace",
      contextId: "run",
      action: {},
      observation: { body: "retained payload" },
      trace: {
        source: "same-source",
        traceId: "a".repeat(32),
        spanId: "b".repeat(16),
        type: "evidence" as const,
        name: "Trace",
        status: "completed",
        timing: "observed" as const,
      },
    };
    const first = store.insert("evidence", evidence);
    const duplicate = store.insert("evidence", {
      ...evidence,
      observation: { body: "replacement" },
    });
    assert.equal(duplicate.id, first.id);
    assert.equal(duplicate.observation.body, "retained payload");
    const other = store.insert("evidence", { ...evidence, runId: "other" });
    assert.notEqual(other.id, first.id);
    assert.equal(
      loaded,
      0,
      "Trace identity lookup must not enumerate prior payloads",
    );
    await mkdir("test-results", { recursive: true });
    await writeFile(
      "test-results/sqlite-trace-lookup.json",
      JSON.stringify(
        {
          command: "node --test test/sqlite-trace-lookup.test.ts",
          priorRecords: 100,
          collectionRowsLoaded: loaded,
          duplicateReused: duplicate.id === first.id,
          otherRunIsolated: other.id !== first.id,
        },
        null,
        2,
      ),
    );
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});
