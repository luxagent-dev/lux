// Failures: one company's slow audit receiver holds up every other company's
// audit history; events are sent twice, skipped, or to another company; a refusal
// stops the others or moves that stream on; more than five are sent; one starts
// after the deadline.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pageFixture } from "./page-fixture.ts";
import { seal } from "../src/secrets.ts";
import {
  AUDIT_BATCH_SIZE,
  deliverAuditStreams,
} from "../src/workspace-audit.ts";
import { workTogether } from "./work-together.ts";

test(
  "audit history goes to several companies together",
  { timeout: 120000 },
  async (t) => {
    const f = await pageFixture();
    t.mock.method(console, "error", () => {});
    t.mock.method(console, "warn", () => {});
    const sends = workTogether();
    const sent: { url: string; body: string }[] = [];
    let refused = "";
    const send = (async (url: string, options: { body: string }) => {
      await sends.work();
      sent.push({ url: String(url), body: String(options.body) });
      const bad = refused && String(url).includes(refused);
      return { status: bad ? 500 : 200, headers: {}, bytes: Buffer.alloc(0) };
    }) as unknown as Parameters<typeof deliverAuditStreams>[2];
    const company = async (count = 1) => {
      const id = randomUUID();
      const owner = `workspace:${id}`;
      await f.pool.query(
        "INSERT INTO lux_workspaces(owner,name,owner_actor) VALUES($1,'Acme',$2)",
        [owner, f.boss],
      );
      await f.pool.query(
        `INSERT INTO lux_workspace_audit(owner,actor,action,resource_id,outcome)
         SELECT $1,'user_1','project.create',$2,'succeeded' FROM generate_series(1,$3::int)`,
        [owner, id, count],
      );
      await f.pool.query(
        "INSERT INTO lux_workspace_audit_streams(owner,url_box,secret_box,revision) VALUES($1,$2,$3,$4)",
        [
          owner,
          seal(`https://${id}.example.com/audit`, `${owner}:audit:url`),
          seal("synthetic-secret", `${owner}:audit:secret`),
          randomUUID(),
        ],
      );
      return id;
    };
    try {
      const ids: string[] = [];
      for (let index = 0; index < 7; index++) ids.push(await company());
      await deliverAuditStreams(5, Date.now() - 1, send);
      assert.equal(sent.length, 0);
      refused = ids[1]!;
      sends.expect(5);
      await deliverAuditStreams(20, Date.now() + 5000, send);
      assert.equal(sends.open, 0);
      assert.equal(sends.most, 5);
      assert.equal(sent.length, 5);
      await deliverAuditStreams(20, Date.now() + 5000, send);
      assert.equal(sent.length, 7);
      for (const { url, body } of sent) {
        const id = new URL(url).hostname.split(".")[0]!;
        for (const other of ids)
          assert.equal(body.includes(other), other === id, `${other} ${id}`);
      }
      assert.equal(new Set(sent.map(({ url }) => url)).size, 7);
      // The refused history is sent again later. Nothing else is.
      await deliverAuditStreams(20, Date.now() + 5000, send);
      assert.equal(sent.length, 7);
      await f.pool.query(
        "UPDATE lux_workspace_audit_streams SET next_attempt_at=now()",
      );
      refused = "";
      await deliverAuditStreams(20, Date.now() + 5000, send);
      await f.pool.query(
        "UPDATE lux_workspace_audit_streams SET next_attempt_at=now()",
      );
      await deliverAuditStreams(20, Date.now() + 5000, send);
      const again = sent.slice(7);
      assert.equal(again.length, 1);
      assert(again[0]!.url.includes(ids[1]!));

      await t.test(
        "one pass drains a backlog alongside another company",
        async () => {
          const backlog = await company(2 * AUDIT_BATCH_SIZE + 7);
          const other = await company();
          sent.length = 0;
          sends.expect(2);
          await deliverAuditStreams(5, Date.now() + 5000, send);
          assert.equal(sends.most, 2);
          assert.equal(sent.length, 4);
          for (const id of [backlog, other]) {
            const batches = sent
              .filter(({ url }) => url === `https://${id}.example.com/audit`)
              .map(({ body }) => JSON.parse(body).events as { id: string }[]);
            assert.deepEqual(
              batches.map((events) => events.length),
              id === backlog ? [AUDIT_BATCH_SIZE, AUDIT_BATCH_SIZE, 7] : [1],
            );
            const expected = await f.pool.query(
              "SELECT id FROM lux_workspace_audit WHERE owner=$1 ORDER BY id",
              [`workspace:${id}`],
            );
            assert.deepEqual(
              batches.flat().map((event) => event.id),
              expected.rows.map((row) => row.id),
            );
          }
        },
      );
    } finally {
      await f.close();
    }
  },
);
