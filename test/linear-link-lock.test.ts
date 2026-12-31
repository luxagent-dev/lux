// Failures: nothing else in the account can save while Linear answers a link
// request; a link made or an issue being created during that wait is lost or
// doubled; the same issue linked twice is an error; an issue that is missing
// is linked.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pageFixture, person } from "./page-fixture.ts";
import { installLinearFixture } from "./linear-fixture.ts";

test(
  "linking a Linear issue leaves the account free while Linear answers",
  { timeout: 120000 },
  async () => {
    const f = await pageFixture();
    const owner = person();
    const linear = await installLinearFixture({
      pool: f.pool,
      owner,
    } as Parameters<typeof installLinearFixture>[0]);
    const transport = globalThis.fetch;
    const locked: boolean[] = [];
    let during: undefined | (() => Promise<unknown>);
    let missing = false;
    globalThis.fetch = async (input, init) => {
      const { rows } = await f.db.pool.query(
        `SELECT NOT (pg_try_advisory_xact_lock(hashtextextended($1,0))
          AND pg_try_advisory_xact_lock(hashtextextended('lux-finding-queue:'||$1,0))) AS locked`,
        [owner],
      );
      locked.push(rows[0].locked);
      if (!rows[0].locked) await during?.();
      if (missing) return Response.json({ data: { issue: null } });
      return transport(input, init);
    };
    try {
      const finding = () =>
        f.save(
          "finding",
          {
            title: "Cart is empty",
            status: "confirmed",
            severity: "high",
            projectId: randomUUID(),
            runId: randomUUID(),
          },
          owner,
        );
      const link = async (id: string, issueId = linear.existing.id) =>
        (
          await f.open(`/findings/${id}/linear`, {
            actor: owner,
            owner,
            method: "POST",
            body: { issueId },
          })
        ).json();
      const links = async (id: string) =>
        (
          await f.pool.query(
            "SELECT issue_identifier AS name FROM lux_linear_links WHERE owner=$1 AND finding_id=$2",
            [owner, id],
          )
        ).rows.map((row) => row.name);

      const first = await finding();
      assert.equal((await link(first)).identifier, "ENG-81");
      assert.deepEqual(locked, [false]);
      assert.deepEqual(await links(first), ["ENG-81"]);
      // Known already, so Linear isn't asked again.
      assert.equal((await link(first)).identifier, "ENG-81");
      assert.equal(locked.length, 1);
      await assert.rejects(link(first, linear.privateIssue.id), {
        status: 409,
      });

      // Someone links another issue, or starts to create one, in the meantime.
      const raced = await finding();
      during = async () => {
        during = undefined;
        await link(raced, linear.privateIssue.id);
      };
      await assert.rejects(link(raced), /already has a Linear issue/);
      assert.deepEqual(await links(raced), ["PROD-7"]);
      const creating = await finding();
      during = () =>
        f.pool.query(
          "INSERT INTO lux_linear_creations(owner,finding_id,workspace_id,team_id,state) VALUES($1,$2,'fixture-workspace',$3,'creating')",
          [owner, creating, linear.team.id],
        );
      await assert.rejects(link(creating), /still in progress/);
      assert.deepEqual(await links(creating), []);
      during = undefined;

      const wrong = await finding();
      missing = true;
      await assert.rejects(link(wrong), { status: 404 });
      assert.deepEqual(await links(wrong), []);
      assert(!locked.includes(true));
    } finally {
      globalThis.fetch = transport;
      linear.restore();
      await f.close();
    }
  },
);
