import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { performanceDatabase } from "./performance-database.ts";
import { parseCatalog, importCatalog } from "../scripts/import-outcomes.ts";

const url = "https://github.com/org/project/pull/1";
const credit = {
  basis: "explicit",
  discovery: "lux",
  fix: "other",
  evidence: url,
};
const first = { url, context: "organic", submitter: "unknown", credit };
const at = "2026-01-01T00:00:00Z";

test("rejects content, ambiguous duplicates and noncanonical links", () => {
  for (const invalid of [
    { note: "raw" },
    { url: url + "?token=abc" },
    { url: url.replace("project", "..") },
    { credit: { ...credit, evidence: "https://other.test/" } },
    {
      annotations: [{ kind: "rejection", reason: "quality", closedAt: at, at }],
    },
  ]) {
    assert.throws(() => parseCatalog([{ ...first, ...invalid }]), /Invalid/);
  }
  assert.throws(
    () => parseCatalog([first, { ...first, url: url.replace("org", "Org") }]),
    /duplicate/,
  );
});

test("import is atomic, keeps external links separate and binds reasons to one closure", async (t) => {
  const db = await performanceDatabase();
  t.after(db.close);
  const pool = db.pool;
  const annotations = [
    {
      kind: "rejection",
      closedAt: at,
      at,
      reason: "duplicate",
      evidence: url + "#issuecomment-10",
    },
    {
      kind: "revert",
      at,
      evidence: url + "#issuecomment-11",
      revision: "a".repeat(40),
    },
  ];
  const entries = parseCatalog([
    { ...first, annotations },
    { ...first, url: url + "2", credit: { ...credit, discovery: "unknown" } },
    ...["demo", "pilot"].map((context, index) => ({
      ...first,
      context,
      url: url + (index + 3),
      credit: {
        basis: "lux-repair",
        finding: randomUUID(),
        repairRun: randomUUID(),
        template: url,
      },
    })),
  ]);
  assert.deepEqual(await importCatalog(entries), {
    entries: 4,
    inserted: 0,
    annotations: 0,
  });
  assert.equal((await importCatalog(entries, pool)).inserted, 4);
  assert.deepEqual(
    (
      await pool.query(
        "SELECT context,discovery,fix FROM lux_outcome_pulls ORDER BY number",
      )
    ).rows,
    entries.map(({ context, discovery, fix }) => ({ context, discovery, fix })),
  );
  assert.deepEqual(
    await importCatalog(entries, pool),
    await importCatalog(entries),
  );
  assert.equal(
    (await pool.query("SELECT FROM lux_outcome_publications")).rowCount,
    0,
  );
  assert.equal((await pool.query("SELECT FROM lux_outcome_runs")).rowCount, 0);
  assert.equal(
    (
      await pool.query(
        "SELECT FROM lux_outcome_pulls WHERE external_repair IS NOT NULL AND external_investigation IS NULL",
      )
    ).rowCount,
    2,
  );
  await assert.rejects(
    importCatalog(
      parseCatalog([
        { ...first, url: url + "9" },
        { ...first, context: "pilot" },
      ]),
      pool,
    ),
    /conflicts/,
  );
  assert.equal((await pool.query("SELECT FROM lux_outcome_pulls")).rowCount, 4);
  const state = async (
    state: string,
    closed: string | null,
    merged: string | null = null,
  ) => {
    await pool.query(
      "UPDATE lux_outcome_pulls SET state=$1,closed_at=$2,merged_at=$3 WHERE number=1",
      [state, closed, merged],
    );
    return (
      await pool.query(
        "SELECT outcome,reason FROM lux_outcome_current WHERE number=1",
      )
    ).rows[0];
  };
  assert.deepEqual(await state("closed", at), {
    outcome: "rejected",
    reason: "duplicate",
  });
  assert.equal((await state("open", null)).reason, "unknown");
  assert.equal((await state("closed", "2026-01-02")).reason, "unknown");
  assert.equal((await state("merged", at, "2026-01-02")).outcome, "merged");
  assert.equal((await state("merged", at, "2025-12-31")).outcome, "reverted");
});
