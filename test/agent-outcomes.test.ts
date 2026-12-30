import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { PostgresStore } from "../src/postgres.ts";
import {
  findingIsFixedSql,
  findingResolutions,
  findingSeenAtSql,
  fixCheckColumnsSql,
  fixedAtSql,
} from "../src/fix-check.ts";
import {
  billingRunRows,
  prepareFinancialErasure,
  recordRunAttribution,
} from "../src/run-attribution.ts";
import { performanceDatabase } from "./performance-database.ts";

test("the denominator includes failed runs and previews, and only a published fix links a pull", async (t) => {
  const db = await performanceDatabase();
  t.after(db.close);
  const source = randomUUID(),
    finding = randomUUID(),
    fix = randomUUID();
  for (const owner of ["clerk:personal", "workspace:company"]) {
    const store = new PostgresStore(owner, db.pool);
    const insert = async (kind: string, id: string, data: object) =>
      store.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,$2,$3,$4)",
        [owner, kind, id, { id, createdAt: new Date().toISOString(), ...data }],
      );
    await insert("run", source, {
      state: "completed",
      pullRequest: { number: 123 },
      agentReportVersion: 2,
      vanillaResult: "private",
    });
    await insert("run", randomUUID(), { state: "failed", error: "private" });
    await insert("finding", finding, {
      runId: source,
      status: "suspected",
      verifiedAt: owner.startsWith("workspace:")
        ? "2026-01-01T00:00:00Z"
        : undefined,
      title: "private",
      resolution: "still_failing",
      observedAt: "2026-01-01T00:00:00Z",
    });
    await checkResolution("open");
    await insert("run", randomUUID(), {
      state: "completed",
      nativeCheck: { findingId: finding },
      pullRequest: { number: 123 },
      fixResult: {
        status: "still_failing",
        observedAt: "2026-01-02T00:00:00Z",
      },
    });
    await checkResolution("still_failing");
    await insert("run", randomUUID(), {
      state: "completed",
      fixCheck: { findingId: finding },
      fixResult: { status: "fixed", observedAt: "2026-01-03T00:00:00Z" },
    });
    await insert("run", fix, {
      state: "completed",
      repair: {
        findingId: finding,
        repository: "Example/Project",
        revision: 1,
      },
      repairResult: { number: 4, commit: "a".repeat(40) },
    });
    await store.query(
      `INSERT INTO lux_model_usage(owner,run_id,session_id,turn_id,phase,model,state,estimated_usd_micros)
 VALUES($1,$2,'s','__session__','explore','m','estimated',100),($1,$2,'s','turn','explore','m','estimated',80)`,
      [owner, source],
    );
    const original = await store.get("run", source);
    await recordRunAttribution(store, original, "b".repeat(40));
    await recordRunAttribution(store, original, "c".repeat(40));
    const runs = (
      await store.query("SELECT * FROM lux_outcome_runs WHERE owner=$1", [
        owner,
      ])
    ).rows;
    assert.equal(runs.length, 5);
    assert.equal(runs.filter((r) => r.purpose === "verification").length, 2);
    assert.equal(
      runs.find((r) => r.run_id === source).control_sha,
      "b".repeat(40),
    );
    assert.equal(runs.find((r) => r.run_id === fix).control_sha, null);
    assert.equal(runs.find((r) => r.state === "failed").model_usd_micros, null);
    assert.equal(
      runs.find((r) => r.purpose === "preview").model_usd_micros,
      "100",
    );
    const findings = (
      await store.query("SELECT * FROM lux_outcome_findings WHERE owner=$1", [
        owner,
      ])
    ).rows;
    assert.equal(findings[0].run_id, source);
    assert.equal(findings.length, 1);
    async function checkResolution(expected: string) {
      const row = (
        await store.query(
          `SELECT v.resolution,v.verified_at,${findingIsFixedSql} AS feed_fixed
      FROM lux_records f JOIN lux_outcome_findings v ON v.owner=f.owner AND v.finding_id=f.id
      WHERE f.owner=$1 AND f.kind='finding' AND f.id=$2`,
          [owner, finding],
        )
      ).rows[0];
      assert.equal(row.resolution, expected);
      assert.equal(row.feed_fixed, expected === "fixed");
      const data = async (kind: string) =>
        (
          await store.query(
            "SELECT data FROM lux_records WHERE owner=$1 AND kind=$2",
            [owner, kind],
          )
        ).rows.map((item) => item.data);
      const resolved = findingResolutions(
        await data("finding"),
        await data("run"),
      ).find((item) => item.id === finding)!;
      const summary = (
        await store.query(
          `WITH members AS (
          SELECT id::text,${findingSeenAtSql} AS seen_at FROM lux_records
          WHERE owner=$1 AND kind='finding' AND (id=$2 OR data->>'duplicateOf'=$2::uuid::text)
        ), checks AS (
          SELECT ${fixCheckColumnsSql} FROM lux_records WHERE owner=$1 AND kind='run'
        )
        SELECT ${fixedAtSql("max(checked)", "max(seen_at)")} AS fixed_at
        FROM members LEFT JOIN checks ON checks.finding_id=members.id`,
          [owner, finding],
        )
      ).rows[0];
      assert.equal(resolved.resolution, expected);
      assert.equal(row.resolution, resolved.resolution);
      assert.equal(row.verified_at, resolved.verifiedAt ?? null);
      assert.equal(row.resolution === "fixed", summary.fixed_at !== null);
    }
    await checkResolution("fixed");
    // A later fix does not erase the most recent successful reproduction.
    assert.equal(findings[0].verified_at, "2026-01-02T00:00:00Z");
    const duplicate = randomUUID();
    await insert("finding", duplicate, {
      runId: source,
      status: "duplicate",
      duplicateOf: finding,
      observedAt: "2026-01-04T00:00:00Z",
    });
    await checkResolution("still_failing");
    for (const uncertainWrite of [false, true]) {
      await insert("run", randomUUID(), {
        state: "completed",
        uncertainWrite,
        fixCheck: { findingId: duplicate },
        fixResult: { status: "still_failing" },
        updatedAt: uncertainWrite
          ? "2026-01-06T00:00:00Z"
          : "2026-01-05T00:00:00Z",
      });
    }
    await checkResolution("still_failing");
    const confirmed = await store.query(
      "SELECT verified_at FROM lux_outcome_findings WHERE owner=$1",
      [owner],
    );
    assert.deepEqual(
      confirmed.rows.map((row) => row.verified_at),
      Array(2).fill("2026-01-05T00:00:00Z"),
    );
    // If two checks observed the same instant, the newer run decides.
    for (const [minute, status] of [
      "fixed",
      "still_failing",
      "fixed",
    ].entries()) {
      await insert("run", randomUUID(), {
        state: "completed",
        createdAt: `2026-01-07T00:0${minute}:00Z`,
        fixCheck: { findingId: finding },
        fixResult: { status, observedAt: "2026-01-07T00:03:00Z" },
      });
      await checkResolution(status);
    }
    assert.doesNotMatch(JSON.stringify([runs, findings]), /private/);
    assert.equal(
      (
        await store.query("SELECT FROM lux_outcome_pulls WHERE owner=$1", [
          owner,
        ])
      ).rowCount,
      0,
    );
    const run = await store.get("run", fix);
    await store.recordPublication(run, 321);
    await store.recordPublication(run, 321);
    const published = (
      await store.query(
        "SELECT * FROM lux_outcome_publications JOIN lux_outcome_pulls p ON p.id=pull_id WHERE p.owner=$1",
        [owner],
      )
    ).rows;
    assert.equal(published.length, 1);
    assert.equal(published[0].discovery_run_id, source);
    assert.equal(published[0].github_id, "321");
    assert.equal(published[0].number, 4);
    // The build is operational metadata. Erasure keeps only the billing facts.
    await prepareFinancialErasure(store, original);
    const erased = (
      await store.query(
        "SELECT control_sha FROM lux_run_attribution WHERE owner=$1 AND run_id=$2",
        [owner, source],
      )
    ).rows[0];
    assert.equal(erased.control_sha, null);
    const billed = await store.query(
      `SELECT data FROM ${billingRunRows} b WHERE id=$2`,
      [owner, source],
    );
    assert.equal(billed.rowCount, 1);
    assert.doesNotMatch(JSON.stringify(billed.rows), /private|control_sha/);
  }
  for (const [owner, id] of [
    ["workspace:company", source],
    ["clerk:personal", fix],
  ] as const) {
    await db.pool.query("DELETE FROM lux_records WHERE owner=$1 AND id=$2", [
      owner,
      id,
    ]);
    assert.equal(
      (await db.pool.query("SELECT FROM lux_outcome_pulls")).rowCount,
      owner === "workspace:company" ? 1 : 0,
    );
  }
});
