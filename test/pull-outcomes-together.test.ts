// Failures: a slow answer about one pull request holds up the other three; one
// pull request is asked about twice at once; more than four requests are made;
// GitHub's limit is ignored; one failure stops the others; work starts after
// the time is up.
import test from "node:test";
import assert from "node:assert/strict";
import { refreshOutcomes } from "../src/outcome-refresh.ts";
import { performanceDatabase } from "./performance-database.ts";
import { workTogether } from "./work-together.ts";

test("pull requests are refreshed together", async (t) => {
  const db = await performanceDatabase();
  t.after(db.close);
  const at = "2026-10-10T18:00:00Z";
  const asked: string[] = [];
  const open = new Set<number>();
  const answers = workTogether();
  let limited = false,
    broken = 0;
  const request = (async (url: string) => {
    const [, kind, text] = /\/(pulls|issues)\/(\d+)/.exec(url)!;
    const number = Number(text);
    assert(!open.has(number), "One pull request goes one step at a time.");
    asked.push(`${kind} ${number}`);
    open.add(number);
    await answers.work();
    open.delete(number);
    if (limited)
      return new Response("{}", {
        status: 403,
        headers: { "retry-after": "120" },
      });
    if (number === broken) return new Response("{}", { status: 500 });
    if (kind === "issues") return Response.json([]);
    return Response.json({
      number,
      id: 1000 + number,
      base: { repo: { full_name: "org/project", private: false } },
      head: { sha: "a".repeat(40) },
      state: "open",
      created_at: at,
      updated_at: at,
      closed_at: null,
      merged_at: null,
      merge_commit_sha: null,
    });
  }) as unknown as typeof fetch;
  const add = async (numbers: number[]) => {
    await db.pool.query("DELETE FROM lux_outcome_pulls");
    await db.pool.query(
      "UPDATE lux_outcome_budget SET resume_at=now(),requests=0",
    );
    for (const number of numbers)
      await db.pool.query(
        "INSERT INTO lux_outcome_pulls(owner,repository,number,context,discovery,fix) VALUES('__public_catalog__','org/project',$1,'organic','unknown','unknown')",
        [number],
      );
    asked.length = 0;
    answers.expect(0);
  };
  const tick = (ms = 5000) =>
    refreshOutcomes(db.pool, Date.now() + ms, request);
  const states = async () =>
    (
      await db.pool.query(
        "SELECT number,state,attempts,lease FROM lux_outcome_pulls ORDER BY number",
      )
    ).rows;

  await add([1, 2, 3, 4, 5]);
  answers.expect(4);
  await tick();
  assert.equal(asked.length, 4);
  assert.equal(answers.most, 4);
  assert.deepEqual(asked.toSorted(), [
    "pulls 1",
    "pulls 2",
    "pulls 3",
    "pulls 4",
  ]);
  assert.deepEqual(
    (await states()).map((row) => row.state),
    ["open", "open", "open", "open", null],
  );
  assert((await states()).every((row) => row.lease === null));

  // One pull request takes its two steps in order, in one tick.
  await add([7]);
  await tick();
  assert.deepEqual(asked, ["pulls 7", "issues 7"]);
  assert.equal(answers.most, 1);

  // A failure is tried later. The others are done.
  await add([1, 2, 3, 4]);
  broken = 2;
  await tick();
  assert.deepEqual(
    (await states()).map((row) => [row.state, row.attempts]),
    [
      ["open", 0],
      [null, 1],
      ["open", 0],
      ["open", 0],
    ],
  );
  broken = 0;

  // GitHub's limit stops the next tick.
  await add([1, 2, 3, 4, 5]);
  limited = true;
  await tick();
  limited = false;
  const before = asked.length;
  assert(before <= 4);
  await tick();
  assert.equal(asked.length, before);

  await add([1]);
  await tick(-1);
  assert.equal(asked.length, 0);
});
