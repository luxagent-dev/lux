// Failures: asking what happened in a run loads all its evidence to answer with
// a few lines; the first session, first evidence or start of the verification
// is another one than before or is missing; a step that failed and then worked
// is reported as failed, or the wrong failed step is; a part of a split entry
// counts as its result; expired evidence, or evidence of another run or
// account, shows.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { performanceDatabase } from "./performance-database.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import type { Evidence, Run } from "../src/domain.ts";
import {
  buildRunDiagnostics,
  readRunDiagnostics,
} from "../src/run-diagnostics.ts";

test(
  "run diagnostics load only the evidence they report",
  { timeout: 120000 },
  async (t) => {
    const db = await performanceDatabase();
    process.env.DATABASE_URL = db.url;
    const pool = database();
    const owner = `clerk:user_${randomUUID()}`;
    const store = new PostgresStore(owner, pool);
    const base = Date.now() - 3_600_000;
    const pick = <T>(...values: T[]) => values[randomInt(values.length)]!;
    const newRun = (extra: object = {}) =>
      ({
        id: randomUUID(),
        createdAt: new Date(base).toISOString(),
        updatedAt: new Date(base).toISOString(),
        completedAt: new Date(base).toISOString(),
        state: "completed",
        phase: "report",
        snapshot: { agent: { mode: "vanilla" } },
        ...extra,
      }) as unknown as Run;
    const newEvidence = (runId: string, count: number, failures: number) => {
      const spans = Array.from({ length: Math.ceil(count / 2) }, () =>
        randomUUID(),
      );
      return Array.from({ length: count }, (_, index) => ({
        id: randomUUID(),
        runId,
        createdAt: new Date(base + index * 1000).toISOString(),
        phase: pick("explore", "explore", "explore", "verify"),
        contextId: runId,
        action: { command: randomBytes(300).toString("base64") },
        observation: {},
        ...(index % 4
          ? {
              kind: "trace",
              trace: {
                type: pick("command", "command", "command", "session"),
                name: `Step ${index}`,
                spanId: pick(...spans),
                status: randomInt(100) < failures ? "failed" : "completed",
                ...(randomInt(5) ? {} : { fragmentOf: randomUUID() }),
                ...(randomInt(3)
                  ? {}
                  : { diagnostics: { error: "unavailable" } }),
                ...(randomInt(2)
                  ? {}
                  : { startedAt: new Date(base + index * 900).getTime() }),
              },
            }
          : { kind: "http" }),
      })) as unknown as Evidence[];
    };
    const save = (kind: string, rows: { id: string }[], to = owner) =>
      pool.query(
        `INSERT INTO lux_records(owner,kind,id,data)
         SELECT $1,$2,(item->>'id')::uuid,item
         FROM jsonb_array_elements($3::jsonb) WITH ORDINALITY AS items(item,position) ORDER BY position`,
        [to, kind, JSON.stringify(rows)],
      );
    let bytes = 0;
    const query = pool.query.bind(pool);
    t.mock.method(pool, "query", async (sql: string, values?: unknown[]) => {
      const result = await query(sql, values);
      bytes += JSON.stringify(result.rows).length;
      return result;
    });
    const facts = (value: ReturnType<typeof buildRunDiagnostics>) => ({
      issues: value.issues.filter((issue) => issue.code !== "cost_unknown"),
      timeline: value.timeline,
    });
    try {
      const long = newRun();
      const many = newEvidence(long.id, 1500, 1);
      await save("run", [long]);
      await save("evidence", many);
      bytes = 0;
      await readRunDiagnostics(store, long);
      // All of the evidence is over 1,000,000. What it names varies up to 50,000.
      assert(bytes < 200_000, `Read ${bytes} bytes`);

      for (let index = 0; index < 60; index++) {
        const run = newRun();
        const evidence = newEvidence(
          run.id,
          randomInt(14),
          pick(0, 10, 40, 100),
        );
        await save("run", [run]);
        await save("evidence", evidence);
        assert.deepEqual(
          facts(await readRunDiagnostics(store, run)),
          facts(
            buildRunDiagnostics({
              run,
              worker: null,
              sessions: [],
              resources: [],
              findings: [],
              evidence,
            }),
          ),
          JSON.stringify(evidence),
        );
      }

      // Another account's evidence can name the same run.
      const quiet = newRun();
      await save("run", [quiet]);
      await save(
        "evidence",
        newEvidence(quiet.id, 12, 100),
        `clerk:user_${randomUUID()}`,
      );
      const none = await readRunDiagnostics(store, quiet);
      assert.deepEqual(none.timeline.map((entry) => entry.stage).toSorted(), [
        "queued",
        "run_ended",
      ]);
      assert(!none.issues.some((issue) => issue.code === "trace_failed"));

      const old = newRun({
        completedAt: new Date(base - 90 * 86_400_000).toISOString(),
      });
      await save("run", [old]);
      await save("evidence", newEvidence(old.id, 12, 100));
      const expired = await readRunDiagnostics(store, old);
      assert(!expired.timeline.some((entry) => entry.evidenceId));
      assert(!expired.issues.some((issue) => issue.evidenceId));
    } finally {
      t.mock.restoreAll();
      await pool.end();
      await db.close();
    }
  },
);
