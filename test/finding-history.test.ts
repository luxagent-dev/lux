import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pool } from "pg";
import { Store } from "./sqlite-store.ts";
import { PostgresStore } from "../src/postgres.ts";
import { Runner } from "../src/runner.ts";
import { AgentsAPI } from "../src/provider.ts";
import type { PendingAction, ToolResult } from "../src/provider.ts";
import { toolActivity } from "../src/activity.ts";
import { activityDetailsSchema } from "../src/domain.ts";

class RecordingAPI extends AgentsAPI {
  messages: string[] = [];
  override async latestTurn(_id: string) {
    return null as Awaited<ReturnType<AgentsAPI["latestTurn"]>>;
  }
  override async cancel(_id: string) {}
  override async result(
    _id: string,
    _action: PendingAction,
    _result: ToolResult,
  ) {}
  override async message(_id: string, message: string) {
    this.messages.push(message);
  }
}
import { agentSchema, projectSchema, fingerprint } from "../src/domain.ts";
import type { Evidence, Finding, Project, Run } from "../src/domain.ts";
import type { Storage } from "../src/storage.ts";
import { groupFinding } from "../src/finding-history.ts";
import { findingResolutions, prepareFix } from "../src/fix-check.ts";
import { findingReport } from "../src/finding-report.ts";

for (const backend of ["sqlite", "postgres"] as const) {
  test(
    `${backend}: shared finding history, evidence, races and grouping`,
    { skip: backend === "postgres" && !process.env.LUX_TEST_DATABASE_URL },
    async (t) => {
      const directory = await mkdtemp(join(tmpdir(), "lux-history-"));
      let pool: Pool | undefined;
      let owner = "";
      let store: Storage;
      if (backend === "postgres") {
        const url = process.env.LUX_TEST_DATABASE_URL!;
        assert.match(new URL(url).pathname, /^\/lux_test_[a-z0-9_]+$/);
        const admin = new Pool({ connectionString: url });
        const schema = `history_${randomUUID().replaceAll("-", "")}`;
        const isolated = new URL(url);
        isolated.searchParams.set("options", `-c search_path=${schema}`);
        pool = new Pool({ connectionString: isolated.toString() });
        t.after(async () => {
          await pool!.end();
          await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
          await admin.end();
        });
        await admin.query(`CREATE SCHEMA ${schema}`);
        const migrations = new URL("../migrations/", import.meta.url);
        for (const file of (await readdir(migrations))
          .filter((f) => f.endsWith(".sql"))
          .sort())
          await pool.query(await readFile(new URL(file, migrations), "utf8"));
        owner = `history-${randomUUID()}`;
        store = new PostgresStore(owner, pool);
        await pool.query(
          "INSERT INTO lux_webhooks(id,owner,kind,target_box) VALUES($1,$2,'automation','fixture-no-delivery')",
          [randomUUID(), owner],
        );
      } else store = new Store(directory);
      const api = new RecordingAPI();
      const runner = new Runner(store, api);
      let role = 0;
      const project = await store.insert(
        "project",
        projectSchema.parse({
          name: "Docs",
          origin: "https://docs.example.test",
        }),
      );
      const other = await store.insert(
        "project",
        projectSchema.parse({
          name: "Other",
          origin: "https://other.example.test",
        }),
      );
      async function evidence(
        run: Run,
        phase: Evidence["phase"],
        observedAt?: string,
        status = 200,
      ) {
        // Synthetic saved records isolate the database race and time-order tests.
        // The hosted integration test separately records real HTTP evidence through the worker API.
        const record: Evidence = {
          id: randomUUID(),
          createdAt: observedAt || new Date().toISOString(),
          runId: run.id,
          phase,
          kind: "http",
          contextId: randomUUID(),
          action: { method: "GET", url: "https://docs.example.test/checkout" },
          observation: {
            url: "https://docs.example.test/checkout",
            status,
            body: "Missing selector name",
          },
        };
        if (store instanceof PostgresStore)
          await store.query(
            "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'evidence',$2,$3)",
            [owner, record.id, record],
          );
        else
          (store as Store).db
            .prepare("INSERT INTO records VALUES('evidence',?,?)")
            .run(record.id, JSON.stringify(record));
        return record;
      }
      async function candidate(
        title = "Checkout selector lacks a name",
        target: Project = project,
        observedAt?: string,
      ) {
        const agent = await store.insert(
          "agent",
          agentSchema.parse({
            mode: "first",
            name: "Docs reader",
            projectId: target.id,
            role: `Reader ${role++}`,
            task: "The selector must have a name",
            rules: [{ path: "/*", methods: ["GET"] }],
          }),
        );
        let run = await runner.startRun(agent.id);
        run = await store.update("run", run.id, {
          phase: "verify",
          state: "verifying",
        });
        const initial = await evidence(run, "explore", observedAt);
        const fresh = await evidence(run, "verify", observedAt);
        const assertion = {
          field: "status" as const,
          operator: "equals" as const,
          value: 401,
        };
        const finding = await store.insert("finding", {
          projectId: target.id,
          runId: run.id,
          title,
          surface: "/checkout",
          method: "GET",
          expected: "HTTP 401",
          actual: "HTTP 200",
          basis: "Documented response",
          steps: "GET /checkout",
          assertion,
          evidenceIds: [initial.id],
          fingerprint: fingerprint(
            {
              surface: "/checkout",
              method: "GET",
              assertion,
              expected: "HTTP 401",
            },
            target.id,
            "reader",
          ),
          severity: "medium",
          status: "candidate",
        });
        run = await store.update("run", run.id, { candidateId: finding.id });
        return { run, finding, initial, fresh };
      }
      async function confirm(
        c: Awaited<ReturnType<typeof candidate>>,
        duplicateOf?: string,
      ) {
        const history = await store.knownFindings(
          c.run.id,
          duplicateOf ? { findingId: duplicateOf } : {},
        );
        const result = await store.finalizeFinding(c.run.id, {
          decision: "confirmed",
          explanation: "Independent reproduction",
          actual: "The independent request returned HTTP 200.",
          steps: "Send the request again from a separate identity.",
          evidenceIds: [c.fresh.id],
          knownFindingsRevision: history.revision,
          ...(duplicateOf
            ? {
                duplicateOf,
                duplicateReason:
                  "Same selector, condition, missing name and expected behavior.",
              }
            : {}),
        });
        assert(!("reviewRequired" in result));
        return result;
      }
      let original: Finding;
      try {
        await t.test(
          "fresh evidence and history are required; only same-project summaries are returned",
          async () => {
            const c = await candidate();
            await assert.rejects(
              store.finalizeFinding(c.run.id, {
                decision: "confirmed",
                explanation: "No history",
                actual: "The independent request returned HTTP 200.",
                steps: "Send the request again from a separate identity.",
                evidenceIds: [c.fresh.id],
              }),
              /known_findings/,
            );
            const history = await store.knownFindings(c.run.id, {});
            await assert.rejects(
              store.finalizeFinding(c.run.id, {
                decision: "confirmed",
                explanation: "Missing final report facts",
                evidenceIds: [c.fresh.id],
                knownFindingsRevision: history.revision,
              }),
              /reproduced actual result and reproduction steps/,
            );
            await assert.rejects(
              store.finalizeFinding(c.run.id, {
                decision: "confirmed",
                explanation: "Reused evidence",
                actual: "The independent request returned HTTP 200.",
                steps: "Send the request again from a separate identity.",
                evidenceIds: [c.initial.id],
                knownFindingsRevision: history.revision,
              }),
              /separate verification/,
            );
            original = await confirm(c);
            assert.equal(original.status, "confirmed");
            assert.equal(
              original.actual,
              "The independent request returned HTTP 200.",
            );
            assert.equal(
              (await findingReport(store, original.id)).finding.steps,
              "Send the request again from a separate identity.",
            );
            assert.equal(original.observedAt, c.fresh.createdAt);
            assert(original.verifiedAt);
            const outside = await candidate("Other project finding", other);
            // Source URL must match the other project's scope before confirmation.
            await assert.rejects(confirm(outside), /scope|Original evidence/);
            const summaries = await store.knownFindings(c.run.id, {});
            assert.deepEqual(
              summaries.findings.map((f) => f.id),
              [original.id],
            );
            assert(!JSON.stringify(summaries).includes(c.initial.contextId));
            assert(!JSON.stringify(summaries).includes('"evidenceIds"'));
            if (store instanceof PostgresStore) {
              const stranger = new PostgresStore(`other-${owner}`, pool);
              await assert.rejects(
                stranger.knownFindings(c.run.id, {}),
                /not found/,
              );
            }
          },
        );
        await t.test(
          "different wording links to the original; same fingerprint can describe a distinct defect",
          async () => {
            const repeated = await candidate("Unnamed frontend control");
            const duplicate = await confirm(repeated, original.id);
            assert.equal(duplicate.status, "duplicate");
            assert.equal(duplicate.duplicateOf, original.id);
            assert.deepEqual(duplicate.evidenceIds, [
              repeated.initial.id,
              repeated.fresh.id,
            ]);
            assert.equal(
              (await store.get("run", repeated.run.id)).completionRequested,
              undefined,
            );
            const distinct = await candidate(
              "A different control violates its separate contract",
            );
            const separate = await confirm(distinct);
            assert.equal(separate.fingerprint, original.fingerprint);
            assert.equal(separate.status, "confirmed");
            if (store instanceof PostgresStore)
              assert.equal(
                (
                  await store.query(
                    "SELECT count(*)::int AS n FROM lux_webhook_deliveries WHERE owner=$1",
                    [owner],
                  )
                ).rows[0].n,
                2,
              );
          },
        );
        await t.test(
          "a duplicate resumes exploration and does not satisfy first-bug mode",
          async () => {
            const c = await candidate("Repeated selector failure");
            const history = await store.knownFindings(c.run.id, {
              findingId: original.id,
            });
            const run = await store.update("run", c.run.id, {
              sessionId: "verifier-fixture",
              explorerSessionId: "explorer-fixture",
            });
            await runner.execute(run, {
              type: "function_call",
              call_id: randomUUID(),
              turn_id: "verify-fixture",
              name: "verdict",
              arguments: {
                decision: "confirmed",
                explanation: "Reproduced the same selector failure",
                actual: "The independent request returned HTTP 200.",
                steps: "Send the request again from a separate identity.",
                evidenceIds: [c.fresh.id],
                knownFindingsRevision: history.revision,
                duplicateOf: original.id,
                duplicateReason: "Same selector and expected name",
              },
            } as PendingAction);
            const current = await store.get("run", run.id);
            assert.equal(current.phase, "explore");
            assert.equal(current.state, "running");
            assert.equal(current.candidateId, undefined);
            assert(!current.completionRequested);
            assert(
              api.messages.some((message) =>
                message.includes('"status":"duplicate"'),
              ),
            );
          },
        );
        await t.test(
          "truncated and out-of-scope summaries cannot authorize a duplicate",
          async () => {
            const full = await confirm(
              await candidate("A very detailed report"),
            );
            await store.update("finding", full.id, {
              steps: "Necessary precondition. ".repeat(80),
            });
            const c = await candidate("Another detailed report");
            const shortlist = await store.knownFindings(c.run.id, {
              query: "detailed",
            });
            assert(shortlist.findings.find((f) => f.id === full.id)!.truncated);
            await assert.rejects(
              store.finalizeFinding(c.run.id, {
                decision: "confirmed",
                evidenceIds: [c.fresh.id],
                explanation: "Reproduced",
                actual: "The independent request returned HTTP 200.",
                steps: "Send the request again from a separate identity.",
                duplicateOf: full.id,
                duplicateReason: "Same behavior",
                knownFindingsRevision: shortlist.revision,
              }),
              /complete known finding/,
            );
            const complete = await store.knownFindings(c.run.id, {
              findingId: full.id,
            });
            assert(!complete.findings[0]!.truncated);
            assert.equal(
              complete.findings[0]!.steps,
              "Necessary precondition. ".repeat(80),
            );
            await store.update("finding", full.id, { method: "POST" });
            assert.deepEqual(
              (await store.knownFindings(c.run.id, { findingId: full.id }))
                .findings,
              [],
            );
            await store.update("finding", full.id, { method: "GET" });
            await confirm(c, full.id);
            const hidden = await candidate("Narrow scope reader");
            await store.update("run", hidden.run.id, {
              snapshot: {
                ...hidden.run.snapshot,
                agent: {
                  ...hidden.run.snapshot.agent,
                  rules: [
                    {
                      path: "/billing",
                      methods: ["GET"],
                      purpose: "test",
                      effect: "resource",
                    },
                  ],
                },
              },
            });
            assert.deepEqual(
              (await store.knownFindings(hidden.run.id, { findingId: full.id }))
                .findings,
              [],
            );
          },
        );
        await t.test(
          "concurrent different-wording verdicts compare the winning report before publication",
          async () => {
            const a = await candidate("Billing copy is wrong"),
              b = await candidate("Wrong copied billing value");
            const ah = await store.knownFindings(a.run.id, {}),
              bh = await store.knownFindings(b.run.id, {});
            const verdict = (id: string, revision: number) => ({
              decision: "confirmed" as const,
              explanation: "Reproduced",
              actual: "The independent request returned HTTP 200.",
              steps: "Send the request again from a separate identity.",
              evidenceIds: [id],
              knownFindingsRevision: revision,
            });
            const competitor =
              store instanceof PostgresStore
                ? new PostgresStore(owner, pool)
                : store;
            const [ar, br] = await Promise.all([
              store.finalizeFinding(a.run.id, verdict(a.fresh.id, ah.revision)),
              competitor.finalizeFinding(
                b.run.id,
                verdict(b.fresh.id, bh.revision),
              ),
            ]);
            const winner = "reviewRequired" in ar ? br : ar;
            const loser = "reviewRequired" in ar ? a : b;
            const stale = "reviewRequired" in ar ? ar : br;
            assert(!("reviewRequired" in winner));
            assert("reviewRequired" in stale);
            const event = toolActivity(
              { id: loser.run.id, phase: "verify" },
              "verdict",
              { success: true, output: JSON.stringify(stale) },
            );
            activityDetailsSchema.parse(event.details);
            assert.match(event.message, /Bug history changed/);
            assert(stale.history.findings.some((f) => f.id === winner.id));
            const linked = await store.finalizeFinding(loser.run.id, {
              ...verdict(loser.fresh.id, stale.history.revision),
              duplicateOf: winner.id,
              duplicateReason: "Same copied value under the same conditions",
            });
            assert(!("reviewRequired" in linked));
            assert.equal(linked.status, "duplicate");
            const replayed = await store.finalizeFinding(loser.run.id, {
              ...verdict(loser.fresh.id, stale.history.revision),
              duplicateOf: winner.id,
              duplicateReason: "Same copied value under the same conditions",
            });
            assert.deepEqual(replayed, linked);
          },
        );
        await t.test(
          "pagination is bounded, searchable and revision checked",
          async () => {
            for (let i = 0; i < 12; i++)
              await confirm(await candidate(`History example ${i}`));
            const c = await candidate("Reader");
            const first = await store.knownFindings(c.run.id, {
              query: "History example 11",
            });
            assert.equal(first.findings.length, 10);
            assert(first.incomplete);
            assert.equal(first.nextCursor, 10);
            const second = await store.knownFindings(c.run.id, {
              query: "History example 11",
              cursor: first.nextCursor,
              revision: first.revision,
            });
            assert(second.findings.length > 0);
            assert(
              !second.findings.some((f) =>
                first.findings.some((a) => a.id === f.id),
              ),
            );
            await confirm(await candidate("New history"));
            await assert.rejects(
              store.knownFindings(c.run.id, {
                cursor: first.nextCursor,
                revision: first.revision,
              }),
              /changed/,
            );
            const exact = await store.knownFindings(c.run.id, {
              findingId: original.id,
            });
            assert.deepEqual(
              exact.findings.map((f) => f.id),
              [original.id],
            );
          },
        );
        await t.test(
          "three changes exhaust the comparison budget without publishing a finding",
          async () => {
            const c = await candidate("Busy report"),
              h = await store.knownFindings(c.run.id, {});
            let revision = h.revision;
            for (let i = 0; i < 3; i++) {
              await confirm(await candidate(`Concurrent change ${i}`));
              const result = await store.finalizeFinding(c.run.id, {
                decision: "confirmed",
                explanation: "Reproduced",
                actual: "The independent request returned HTTP 200.",
                steps: "Send the request again from a separate identity.",
                evidenceIds: [c.fresh.id],
                knownFindingsRevision: revision,
              });
              if (i < 2) {
                assert("reviewRequired" in result);
                revision = result.history.revision;
              } else {
                assert(!("reviewRequired" in result));
                assert.equal(result.status, "unresolved");
              }
            }
          },
        );
        await t.test(
          "later observations reopen the same bug; late publication of older evidence does not",
          async () => {
            const c = await candidate(
              "Return test",
              project,
              "2026-01-01T00:00:00.000Z",
            );
            const root = await confirm(c);
            await store.update("run", c.run.id, { state: "completed" });
            const fix = await runner.startFix(root.id);
            await store.update("run", fix.id, {
              state: "completed",
              fixResult: {
                status: "fixed",
                evidenceId: randomUUID(),
                observedAt: "2026-02-01T00:00:00.000Z",
              },
            });
            const old = await confirm(
              await candidate(
                "Old observation published late",
                project,
                "2026-01-15T00:00:00.000Z",
              ),
              root.id,
            );
            assert.equal(old.regressionOf, undefined);
            const before = await store.findingHistory(project.id, [root.id]);
            assert.equal(
              findingResolutions(before.findings, before.runs).find(
                (f) => f.id === root.id,
              )!.resolution,
              "fixed",
            );
            const fresh = await candidate(
              "New recurrence",
              project,
              "2026-03-01T00:00:00.000Z",
            );
            const returned = await confirm(fresh, root.id);
            assert.equal(returned.regressionOf, root.id);
            const same = await confirm(
              await candidate(
                "Still broken",
                project,
                "2026-03-02T00:00:00.000Z",
              ),
              root.id,
            );
            assert.equal(same.regressionOf, undefined);
            const history = await store.findingHistory(project.id, [root.id]);
            const summary = findingResolutions(
              history.findings,
              history.runs,
            ).find((f) => f.id === root.id)!;
            assert.equal(summary.resolution, "still_failing");
            assert.equal(summary.occurrenceCount, 4);
            assert.equal(summary.lastObservedAt, "2026-03-02T00:00:00.000Z");
            await store.update("run", same.runId, { state: "completed" });
            const preparation = await prepareFix(store, root.id);
            assert.equal(preparation.check.findingId, root.id);
            assert.equal(preparation.check.sourceRunId, same.runId);
            if (store instanceof PostgresStore) {
              const deliveries = (
                await store.query(
                  "SELECT finding_id FROM lux_webhook_deliveries WHERE owner=$1 AND finding_id=ANY($2::uuid[])",
                  [owner, [root.id, old.id, returned.id, same.id]],
                )
              ).rows;
              assert.deepEqual(
                deliveries.map((r) => r.finding_id).sort(),
                [root.id, returned.id].sort(),
              );
            }
          },
        );
        await t.test(
          "grouping can be corrected without cycles, evidence loss or duplicate chains",
          async () => {
            const a = await confirm(await candidate("Group A")),
              b = await confirm(await candidate("Group B"));
            const c = await confirm(await candidate("Observation of A"), a.id);
            await store.update("finding", c.id, { regressionOf: a.id });
            await groupFinding(store, a.id, {
              duplicateOf: b.id,
              reason: "Same operation and failure",
            });
            assert.equal((await store.get("finding", c.id)).duplicateOf, b.id);
            assert.equal(
              (await store.get("finding", c.id)).regressionOf,
              undefined,
            );
            assert.equal((await store.get("finding", a.id)).duplicateOf, b.id);
            await assert.rejects(
              groupFinding(store, b.id, {
                duplicateOf: a.id,
                reason: "Invalid chain",
              }),
              /original/,
            );
            await assert.rejects(
              groupFinding(store, b.id, {
                duplicateOf: b.id,
                reason: "Invalid self link",
              }),
              /another/,
            );
            await groupFinding(store, c.id, {
              duplicateOf: null,
              reason: "Different precondition",
            });
            const separate = await store.get("finding", c.id);
            assert.equal(separate.status, "confirmed");
            assert.equal(separate.duplicateOf, undefined);
            assert.deepEqual(separate.evidenceIds, c.evidenceIds);
            assert(
              (await store.forRun("event", c.runId)).some((e) =>
                e.message.includes("Different precondition"),
              ),
            );
          },
        );
      } finally {
        await runner.executor.close();
        if (pool) {
          await pool.query("DELETE FROM lux_webhooks WHERE owner=$1", [owner]);
          await pool.query("DELETE FROM lux_records WHERE owner=$1", [owner]);
        } else await store.close();
        await rm(directory, { recursive: true, force: true });
      }
    },
  );
}
