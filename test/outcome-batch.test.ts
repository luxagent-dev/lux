import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { seal } from "../src/secrets.ts";
import { refreshOutcomes } from "../src/outcome-refresh.ts";
import { performanceDatabase } from "./performance-database.ts";

async function fixture(t: TestContext, collision = false) {
  const db = await performanceDatabase();
  t.after(db.close);
  const pool = db.pool;
  const owner = "clerk:user_operator";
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
  const at = new Date().toISOString();
  const requests: Request[] = [];
  const resetAt = new Date(Date.now() + 1800000).toISOString();
  const tick = () =>
    refreshOutcomes(pool, Date.now() + 5000, async (input, init) => {
      const request = new Request(input, init);
      requests.push(request);
      const { variables } = await request.clone().json();
      const data: Record<string, unknown> = {
        rateLimit: { remaining: collision ? 2000 : 499, resetAt },
      };
      for (let i = 0; variables["number" + i]; i++) {
        const number = variables["number" + i];
        const continuation = variables["cursor" + i] === "next";
        data["p" + i] = {
          id: "repo-id",
          nameWithOwner: collision
            ? "org/new"
            : number === 2 || number === 3
              ? "org/renamed"
              : "org/project",
          visibility: !collision && number === 1 ? "PRIVATE" : "PUBLIC",
          pullRequest: {
            baseRepository: {
              id: !collision && number === 3 ? "wrong-base" : "repo-id",
            },
            fullDatabaseId: String(5000000000 + number),
            number,
            state: "OPEN",
            createdAt: at,
            updatedAt: at,
            closedAt: null,
            mergedAt: null,
            headRefOid: "a".repeat(40),
            mergeCommit: null,
            timelineItems: {
              pageInfo: {
                endCursor: "next",
                hasNextPage: !collision && number === 2 && !continuation,
              },
              nodes: [
                {
                  __typename: "PullRequestReview",
                  id: continuation ? "next-review" : "review-id",
                  state: "APPROVED",
                  submittedAt: at,
                },
              ],
            },
          },
        };
      }
      return Response.json({ data });
    });
  return { pool, tick, requests, resetAt, owner };
}

test("an authorized batch reserves oldest work, shares quota and filters private responses", async (t) => {
  const { pool, tick, requests, resetAt, owner } = await fixture(t);
  await pool.query(`INSERT INTO lux_outcome_pulls(owner,repository,number,context,discovery,fix,urgent)
 SELECT '__public_catalog__','org/project',i,'organic','unknown','unknown',i>9900 FROM generate_series(1,10000) i`);
  await tick();
  await tick();
  assert.equal(requests.length, 1);
  const request = requests[0]!;
  assert.equal(request.url, "https://api.github.com/graphql");
  assert.equal(request.headers.get("Authorization"), "Bearer fixture");
  const { query, variables } = await request.json();
  assert.doesNotMatch(query, /body|author|login|title|email/i);
  const numbers = Object.keys(variables)
    .filter((k) => k.startsWith("number"))
    .map((k) => variables[k]);
  assert.equal(numbers.length, 25);
  assert.equal(numbers.filter((n) => n > 9900).length, 12);
  assert.ok(numbers.includes(1) && numbers.includes(13));
  const backlog = (await pool.query("SELECT * FROM lux_outcome_backlog"))
    .rows[0];
  assert.equal(backlog.unchecked, "9977");
  assert.equal(backlog.retrying, "2");
  assert.equal(backlog.anonymous_requests, 0);
  assert.equal(backlog.last_error, "rate_limit");
  assert.equal(backlog.resume_at.toISOString(), resetAt);
  assert.equal(
    (
      await pool.query(
        "SELECT FROM lux_outcome_decisions WHERE kind='approved'",
      )
    ).rowCount,
    23,
  );
  const rows = (
    await pool.query(
      "SELECT * FROM lux_outcome_pulls WHERE number<=3 ORDER BY number",
    )
  ).rows;
  assert.equal(rows[0].github_id, null);
  assert.equal(rows[2].github_id, null);
  assert.equal(rows[1].github_id, "5000000002");
  assert.equal(rows[1].current_repository, "org/renamed");
  assert.equal(rows[1].timeline_cursor, "next");
  assert.ok(rows[1].due_at <= new Date());
  await pool.query(
    "UPDATE lux_outcome_pulls SET due_at=now()+interval '1 hour' WHERE number<>2",
  );
  await pool.query("UPDATE lux_outcome_budget SET resume_at=now()");
  await tick();
  assert.equal(requests.length, 2);
  const resumed = (await requests[1]!.json()).variables;
  assert.equal(resumed.number0, 2);
  assert.equal(resumed.cursor0, "next");
  const finished = (
    await pool.query(
      "SELECT timeline_cursor,due_at FROM lux_outcome_pulls WHERE number=2",
    )
  ).rows[0];
  assert.equal(finished.timeline_cursor, null);
  assert.ok(finished.due_at > new Date());
  assert.equal(
    (
      await pool.query(
        "SELECT FROM lux_outcome_decisions WHERE evidence LIKE '%next-review%'",
      )
    ).rowCount,
    1,
  );
  await pool.query("UPDATE lux_outcome_pulls SET due_at=now() WHERE number=2");
  await pool.query("UPDATE lux_outcome_budget SET resume_at=now()");
  await pool.query("INSERT INTO lux_operators(owner,role) VALUES($1,NULL)", [
    owner,
  ]);
  await tick();
  assert.equal(requests.length, 2);
  assert.equal(
    (await pool.query("SELECT last_error FROM lux_outcome_backlog")).rows[0]
      .last_error,
    "connection",
  );
});

test("two addresses for one pull cannot delay other pulls or another workspace", async (t) => {
  const { pool, tick, requests } = await fixture(t, true);
  // Pull 1 has two new addresses. Pull 2 already has an ID outside the batch.
  await pool.query(`INSERT INTO lux_outcome_pulls(owner,repository,number,context,discovery,fix,github_id,due_at)
 VALUES ('__public_catalog__','org/new',2,'unknown','unknown','unknown',5000000002,now()+interval '1 day');
 INSERT INTO lux_outcome_pulls(owner,repository,number,context,discovery,fix)
 VALUES ('__public_catalog__','org/old',1,'unknown','unknown','unknown'),
 ('__public_catalog__','org/new',1,'unknown','unknown','unknown'),
 ('__public_catalog__','org/old',2,'unknown','unknown','unknown'),
 ('workspace:other','org/new',1,'unknown','unknown','unknown');
 INSERT INTO lux_outcome_pulls(owner,repository,number,context,discovery,fix)
 SELECT '__public_catalog__','org/new',i,'unknown','unknown','unknown' FROM generate_series(3,58) i`);
  for (const checked of [23, 48, 58]) {
    await pool.query("UPDATE lux_outcome_budget SET resume_at=now()");
    await tick();
    assert.equal(
      (
        await pool.query(
          "SELECT FROM lux_outcome_pulls WHERE checked_at IS NOT NULL",
        )
      ).rowCount,
      checked,
    );
    assert.equal(
      (await pool.query("SELECT last_error FROM lux_outcome_budget")).rows[0]
        .last_error,
      null,
    );
  }
  assert.equal(requests.length, 3);
  assert.equal(
    (await pool.query("SELECT FROM lux_outcome_decisions")).rowCount,
    58,
  );
  assert.equal(
    (
      await pool.query(
        "SELECT FROM lux_outcome_pulls WHERE github_id=5000000001",
      )
    ).rowCount,
    2,
  );
  const retries = await pool.query(
    "SELECT repository,number FROM lux_outcome_pulls WHERE attempts=1 AND lease IS NULL AND due_at>now() AND github_id IS NULL ORDER BY number",
  );
  assert.deepEqual(retries.rows, [
    { repository: "org/new", number: 1 },
    { repository: "org/old", number: 2 },
  ]);
});

test("the next minute includes open benchmarks, respecting retries and the shared batch limit", async (t) => {
  const { pool, tick, requests } = await fixture(t, true);
  await pool.query(`WITH pulls AS (
    INSERT INTO lux_outcome_pulls(owner,repository,number,context,discovery,fix,state,checked_at,due_at,attempts)
    SELECT '__public_catalog__','org/new',i,'unknown','unknown','unknown','open',now()-interval '1 minute',now()+interval '1 day',i-1
    FROM generate_series(1,2) i RETURNING id
  ) INSERT INTO lux_benchmark_results(pull_id,result,title,author) SELECT id,'unchecked','Leap day','casey' FROM pulls`);
  // Capture the transaction timestamp of the claim, even if the clock
  // crosses a minute boundary before the request or its response.
  await pool.query(`ALTER TABLE lux_outcome_budget ADD COLUMN claimed_at timestamptz;
    CREATE FUNCTION record_claim() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN NEW.claimed_at := now(); RETURN NEW; END $$;
    CREATE TRIGGER record_claim BEFORE UPDATE OF requests ON lux_outcome_budget
    FOR EACH ROW EXECUTE FUNCTION record_claim()`);
  const start = (
    await pool.query("SELECT date_trunc('minute',now()) AS minute")
  ).rows[0].minute;
  await tick();
  const budget = (
    await pool.query("SELECT resume_at,claimed_at FROM lux_outcome_budget")
  ).rows[0];
  assert.ok(budget.resume_at.getTime() >= start.getTime() + 60_000);
  assert.equal(budget.resume_at.getTime() % 60_000, 0);
  assert.equal(
    budget.resume_at.getTime(),
    (Math.floor(budget.claimed_at.getTime() / 60_000) + 1) * 60_000,
  );
  // Make the pull due again while keeping the shared budget closed, even
  // if the real clock crosses a minute boundary between ticks.
  await pool.query(`UPDATE lux_outcome_budget SET resume_at=now()+interval '1 hour';
    UPDATE lux_outcome_pulls SET checked_at=now()-interval '1 minute' WHERE number=1`);
  await tick();
  assert.equal(requests.length, 1);
  const { variables } = await requests[0]!.json();
  assert.equal(variables.number0, 1);
  assert.equal(variables.number1, undefined);
  assert.equal(
    (
      await pool.query(
        "SELECT github_id FROM lux_outcome_pulls ORDER BY number",
      )
    ).rows[0].github_id,
    "5000000001",
  );
});
