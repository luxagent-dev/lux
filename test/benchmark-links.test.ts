import { test } from "node:test";
import assert from "node:assert/strict";
import { seal } from "../src/secrets.ts";
import { randomBytes, randomUUID } from "node:crypto";
import { performanceDatabase } from "./performance-database.ts";
import { migrate } from "../scripts/migrate.ts";
import { refreshOutcomes } from "../src/outcome-refresh.ts";
import { benchmarkTotals } from "../src/benchmark-inputs.ts";
import { readBenchmarks } from "../src/benchmarks.ts";
import { PostgresStore } from "../src/postgres.ts";

const repository = "studio/calendar";
const owner = "clerk:user_operator";
const sha = "a".repeat(40);
const at = "2026-04-01T12:00:00Z";

test("historical public fixes link once through the existing queue without a webhook", async (t) => {
  const db = await performanceDatabase();
  t.after(db.close);
  const { pool } = db;
  const store = new PostgresStore(owner, pool);
  await pool.query("INSERT INTO lux_operators(owner,role) VALUES($1,'admin')", [
    owner,
  ]);
  const runId = randomUUID();
  const run = {
    id: runId,
    state: "completed",
    investigation: { repository },
    snapshot: { project: {} },
  };
  await pool.query(
    "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'run',$2,$3)",
    [owner, runId, run],
  );
  await pool.query(
    "INSERT INTO lux_benchmark_runs(owner,run_id,repository) VALUES($1,$2,$3)",
    [owner, runId, repository],
  );
  const cases = [
    "open",
    "closed",
    "merged",
    "missing",
    "stale",
    "tampered",
    "cross",
    "duplicate",
    "manual",
    "false_positive",
    "wrong-id",
    "unpublished",
    "revision",
  ];
  const bodies = new Map<number, string>();
  const responses = new Map<number, unknown>();
  for (const [index, kind] of cases.entries()) {
    const number = index + 1,
      finding = randomUUID(),
      repair = randomUUID();
    const plan = {
      findingId: finding,
      repository,
      ...(kind === "revision" ? { pullNumber: number } : {}),
    };
    await pool.query(
      "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'finding',$2,$3),($1,'run',$4,$5)",
      [
        owner,
        finding,
        { id: finding, runId },
        repair,
        { id: repair, repair: plan },
      ],
    );
    const { rows } = await pool.query(
      `INSERT INTO lux_outcome_pulls(owner,repository,number,github_id,context,discovery,fix,state,pull_etag,due_at)
       VALUES($1,$2,$3::int,$3::int,'unknown','lux','lux',$4,'"old"',now()+interval '30 days') RETURNING id`,
      [
        owner,
        repository,
        number,
        kind === "merged" || kind === "closed" ? kind : "open",
      ],
    );
    if (kind !== "unpublished")
      await pool.query(
        `INSERT INTO lux_outcome_publications(owner,pull_id,run_id,finding_id,discovery_run_id,revision,commit_sha)
      VALUES($1,$2,$3,$4,$5,1,$6)`,
        [owner, rows[0].id, repair, finding, runId, sha],
      );
    await pool.query(
      "INSERT INTO lux_benchmark_results(run_id,finding_id,result) VALUES($1,$2,$3)",
      [runId, finding, kind === "false_positive" ? kind : "confirmed"],
    );
    if (kind === "manual")
      await pool.query(
        `WITH manual AS (
      INSERT INTO lux_outcome_pulls(owner,repository,number,context,discovery,fix,state,due_at)
      VALUES('__public_catalog__',$1,99,'unknown','unknown','unknown','closed',now()+interval '1 day') RETURNING id)
      UPDATE lux_benchmark_results SET pull_id=manual.id,title='Chosen',author='casey' FROM manual WHERE finding_id=$2`,
        [repository, finding],
      );
    const raw = `https://raw.githubusercontent.com/${repository}/${sha}/recordings/lux/${repair}`;
    const evidence = {
      commit: kind === "stale" ? "b".repeat(40) : sha,
      before: raw + "/before.mp4",
      after:
        kind === "tampered"
          ? "https://example.com/after.mp4"
          : raw + "/after.mp4",
    };
    const body = "```patch-review\n" + JSON.stringify(evidence) + "\n```";
    bodies.set(number, body);
    const closed = kind === "closed" || kind === "merged";
    responses.set(number, {
      id: kind === "wrong-id" ? 999 : number,
      number,
      title: kind,
      user: { login: "casey" },
      body:
        kind === "missing" ? null : kind === "duplicate" ? body + body : body,
      head: { sha },
      base: {
        repo: {
          full_name: kind === "cross" ? "other/calendar" : repository,
          private: false,
        },
      },
      state: closed ? "closed" : "open",
      created_at: at,
      updated_at: at,
      closed_at: closed ? at : null,
      merged_at: kind === "merged" ? at : null,
      merge_commit_sha: null,
    });
  }
  await pool.query(
    "DROP FUNCTION lux_detach_benchmark_pull() CASCADE; DELETE FROM lux_migrations WHERE version=119",
  );
  await pool.query(
    "UPDATE lux_outcome_pulls SET lease=$1,history_due=true WHERE number=2",
    [randomUUID()],
  );
  const pending = await pool.query(
    "UPDATE lux_outcome_pulls SET attempts=1,history_due=true,due_at=now()+interval '5 minutes' WHERE number=3 RETURNING due_at::text",
  );
  await migrate(pool);
  assert.equal(
    (
      await pool.query(
        "SELECT FROM lux_outcome_pulls WHERE number=2 AND lease IS NULL AND NOT history_due AND due_at<=now()",
      )
    ).rowCount,
    1,
  );
  assert.deepEqual(
    (
      await pool.query(
        "SELECT due_at::text FROM lux_outcome_pulls WHERE number=3 AND attempts=1 AND NOT history_due",
      )
    ).rows,
    pending.rows,
  );
  await pool.query("UPDATE lux_outcome_pulls SET due_at=now() WHERE number=3");
  const requested = new Set<number>();
  const tick = () =>
    refreshOutcomes(pool, Date.now() + 5000, async (input, init) => {
      const req = new Request(input, init);
      const number = Number(req.url.match(/pulls\/(\d+)/)?.[1]);
      if (!number) return Response.json([]);
      assert.equal(req.headers.get("if-none-match"), null);
      requested.add(number);
      return Response.json(responses.get(number));
    });
  for (let i = 0; i < 10; i++) await tick();
  assert.deepEqual(
    [...requested].sort((a, b) => a - b),
    [1, 2, 3, 4, 5, 6, 7, 8, 11, 13],
  );
  const read = async () =>
    (await readBenchmarks(store)).results
      .flatMap((r) => r.pull?.title ?? [])
      .sort();
  assert.deepEqual(await read(), ["Chosen", "closed", "merged", "open"]);
  const totals = benchmarkTotals(await readBenchmarks(store));
  assert.deepEqual([totals.pending, totals.closed, totals.merged], [1, 2, 1]);
  await pool.query(
    "UPDATE lux_outcome_pulls SET due_at=now() WHERE number IN (1,2,3,9,12)",
  );
  await Promise.all([tick(), tick()]);
  assert.deepEqual(await read(), ["Chosen", "closed", "merged", "open"]);
  assert.equal(
    (await pool.query("SELECT FROM lux_outcome_pulls")).rowCount,
    cases.length + 1,
  );
  // Exercise the authenticated worker against an unlinked mark. The
  // publication must still belong to a public, finished investigation.
  await pool.query(
    "UPDATE lux_benchmark_results SET pull_id=NULL,title=NULL,author=NULL WHERE title='open'",
  );
  await pool.query(
    "UPDATE lux_records SET data=jsonb_set(data,'{investigation,private}','true') WHERE id=$1",
    [runId],
  );
  await pool.query("UPDATE lux_outcome_pulls SET due_at=now() WHERE number=1");
  await tick();
  assert.deepEqual(await read(), ["Chosen", "closed", "merged"]);
  await pool.query("UPDATE lux_records SET data=$2 WHERE id=$1", [runId, run]);
  await pool.query(`
    CREATE FUNCTION fail_rest_link() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'link failed'; END $$;
    CREATE TRIGGER fail_rest_link BEFORE UPDATE ON lux_benchmark_results
      FOR EACH ROW EXECUTE FUNCTION fail_rest_link();
    UPDATE lux_outcome_pulls SET due_at=now() WHERE number=1;
  `);
  await tick();
  assert.equal(
    (
      await pool.query(`SELECT FROM lux_outcome_pulls WHERE number=1
    AND lease IS NULL AND due_at<=now()+interval '5 minutes' AND NOT history_due`)
    ).rowCount,
    1,
  );
  await pool.query("DROP TRIGGER fail_rest_link ON lux_benchmark_results");
  Object.assign(process.env, {
    LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
    LUX_IDENTITY: "clerk",
    LUX_OPERATOR_USER_IDS: "user_operator",
    LUX_OUTCOME_GITHUB_CONNECTION: owner + "/12",
  });
  await pool.query(
    "INSERT INTO lux_github_installations(owner,installation_id,account_login,github_user_id,access_box) VALUES($1,12,'example',99,$2)",
    [owner, seal("fixture", owner + ":12:github:access")],
  );
  await pool.query(`
    UPDATE lux_benchmark_results SET pull_id=NULL,title=NULL,author=NULL WHERE title='closed';
    UPDATE lux_outcome_pulls SET due_at=now()-interval '1 minute' * (3-number) WHERE number IN (1,2);
    CREATE FUNCTION fail_first_link() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.title='Batch 1' THEN RAISE EXCEPTION 'link failed'; END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER fail_first_link BEFORE UPDATE ON lux_benchmark_results
      FOR EACH ROW EXECUTE FUNCTION fail_first_link();
  `);
  let firstCandidate = 0;
  const batch = () =>
    refreshOutcomes(pool, Date.now() + 5000, async (input, init) => {
      const { query, variables } = await new Request(input, init).json();
      firstCandidate ||= variables.number0;
      assert.match(query, /title body author/);
      const data: Record<string, unknown> = {
        rateLimit: { remaining: 2000, resetAt: at },
      };
      for (let i = 0; variables["number" + i]; i++) {
        const number = variables["number" + i];
        data["p" + i] = {
          id: "repo",
          visibility: "PUBLIC",
          nameWithOwner: repository,
          pullRequest: {
            baseRepository: { id: "repo" },
            fullDatabaseId: String(number),
            number,
            state: "MERGED",
            title: number === firstCandidate ? "Batch 1" : "Batch 2",
            body: bodies.get(number),
            author: { login: "casey" },
            createdAt: at,
            updatedAt: at,
            closedAt: at,
            mergedAt: at,
            headRefOid: sha,
            mergeCommit: { oid: sha },
            timelineItems: {
              pageInfo: { endCursor: null, hasNextPage: false },
              nodes: [],
            },
          },
        };
      }
      return Response.json({ data });
    });
  await batch();
  assert.deepEqual(await read(), ["Batch 2", "Chosen", "merged"]);
  assert.equal(
    (
      await pool.query(
        `SELECT FROM lux_outcome_pulls WHERE number=$1 AND state='merged'
    AND lease IS NULL AND due_at<=now()+interval '5 minutes' AND NOT history_due`,
        [firstCandidate],
      )
    ).rowCount,
    1,
  );
  await pool.query(`DROP TRIGGER fail_first_link ON lux_benchmark_results;
    UPDATE lux_outcome_budget SET resume_at=now()`);
  await pool.query(
    "UPDATE lux_outcome_pulls SET due_at=now() WHERE number=$1",
    [firstCandidate],
  );
  await batch();
  assert.deepEqual(await read(), ["Batch 1", "Batch 2", "Chosen", "merged"]);
  assert.equal(benchmarkTotals(await readBenchmarks(store)).merged, 3);
  await pool.query("DELETE FROM lux_outcome_publications");
  assert.deepEqual(await read(), ["Chosen"]);
  assert.equal((await readBenchmarks(store)).results.length, cases.length);
});
