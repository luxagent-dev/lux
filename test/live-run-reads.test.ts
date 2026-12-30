// Failures: each look at a live run reads everything the run saved from the
// database, however little is new; the short read misses a new record, counts a
// record twice or leaves its ID out of the checksum, so pages read the whole
// run again; an old observation shown on its own changes; the failed step, the
// session start, the first evidence or the verification start is wrong; expired
// evidence comes back.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { performanceDatabase } from "./performance-database.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { hostedAPI } from "../src/hosted-api.ts";
import { runDetailSince } from "../src/run-detail-updates.ts";
import type { Detail } from "../web/model.ts";

test(
  "an update of a live run reads what is new",
  { timeout: 120000 },
  async (t) => {
    const db = await performanceDatabase();
    process.env.DATABASE_URL = db.url;
    process.env.APP_ORIGIN = "https://lux.test";
    process.env.LUX_ENCRYPTION_KEY = randomBytes(32).toString("base64");
    const pool = database();
    const owner = `clerk:user_${randomUUID()}`;
    const store = new PostgresStore(owner, pool);
    const at = (second: number) =>
      new Date(Date.UTC(2026, 11, 1, 10, 0, second)).toISOString();
    const save = async (kind: string, data: Record<string, unknown>) => {
      const id = randomUUID();
      await pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,$2,$3,$4)",
        [owner, kind, id, { id, ...data }],
      );
      return id;
    };
    const run = (data: Record<string, unknown> = {}) =>
      save("run", {
        agentId: randomUUID(),
        createdAt: at(0),
        state: "running",
        phase: "explore",
        snapshot: {
          project: { id: randomUUID(), name: "Shop" },
          agent: { name: "Checkout", mode: "vanilla", model: "gpt-5" },
        },
        ...data,
      });
    let second = 0;
    const evidence = (
      runId: string,
      kind: string,
      trace?: Record<string, unknown>,
      data: Record<string, unknown> = {},
    ) =>
      save("evidence", {
        runId,
        createdAt: at(++second),
        phase: "explore",
        kind,
        contextId: runId,
        action: { method: "GET", action: "click" },
        observation: { url: "https://shop.test/cart", status: 200 },
        ...(trace
          ? {
              trace: {
                traceId: runId.replaceAll("-", ""),
                spanId: randomUUID().slice(0, 8),
                type: "message",
                name: "Step",
                status: "completed",
                preview: "The cart shows the wrong total. ".repeat(20),
                ...trace,
              },
            }
          : {}),
        ...data,
      });
    const event = (
      runId: string,
      message: string,
      tool?: string,
      evidenceIds?: string[],
    ) =>
      save("event", {
        runId,
        createdAt: at(++second),
        message,
        ...(tool ? { details: { tool, evidenceIds } } : {}),
      });
    let bytes = 0;
    const read = async (id: string, after?: string) => {
      const query = pool.query.bind(pool);
      bytes = 0;
      t.mock.method(
        pool,
        "query",
        async (...args: Parameters<typeof query>) => {
          const result = (await (query(...args) as unknown)) as {
            rows?: unknown[];
          };
          bytes += JSON.stringify(result.rows ?? []).length;
          return result;
        },
      );
      try {
        const response = await hostedAPI(
          new Request(
            `https://lux.test/api/runs/${id}${after ? `?after=${after}` : ""}`,
          ),
          owner,
          undefined,
          store,
        );
        assert.equal(response.status, 200);
        return (await response.json()) as Detail;
      } finally {
        t.mock.restoreAll();
      }
    };
    // The update must be exactly what the full run has since that time.
    const check = async (id: string, after: string) => {
      const full = await read(id);
      const whole = bytes;
      const update = await read(id, after);
      assert.deepEqual(update, await runDetailSince(full, after));
      return { full: whole, update: bytes, detail: update };
    };

    try {
      const id = await run();
      await evidence(id, "trace", { type: "session", name: "Session" });
      const first = await evidence(id, "browser");
      const alone = await evidence(id, "http");
      await event(id, "Opened the cart", "browser", [first]);
      // One step failed for good. A later one failed, then worked.
      const broken = { spanId: "span-broken", name: "Broken" };
      const repaired = { spanId: "span-repaired", name: "Repaired" };
      await evidence(id, "trace", { ...broken, status: "running" });
      await evidence(id, "trace", { ...broken, status: "failed" });
      await evidence(id, "trace", { ...repaired, status: "failed" });
      await evidence(id, "trace", { ...repaired });
      await evidence(id, "trace", {
        spanId: "span-part",
        fragmentOf: "span-broken",
        name: "Part",
        status: "failed",
      });
      await evidence(id, "trace", {}, { phase: "verify" });
      for (let index = 0; index < 300; index++) {
        await evidence(id, "trace", {}, { phase: "verify" });
        await event(id, `Thought about step ${index}`);
      }
      const start = at(second);
      const recent = await evidence(id, "browser");
      await evidence(id, "trace", {});
      // An activity entry in the older form describes its evidence again.
      await event(id, "HTTP request recorded.", "http_request", [alone]);
      await event(id, "Clicked Check out", "browser", [recent]);

      const { full, update, detail } = await check(id, start);
      assert.ok(
        update * 4 < full,
        `The whole run is ${full} bytes; the update read ${update}`,
      );
      assert.equal(detail.evidence.length, 2);
      assert.equal(detail.events.length, 3);
      const { issues, timeline } = detail.diagnostics!;
      assert.match(
        issues.find(({ code }) => code === "trace_failed")!.message,
        /^Broken failed/,
      );
      assert.deepEqual(
        ["agent_started", "evidence_saved", "verification_started"].filter(
          (stage) => !timeline.some((entry) => entry.stage === stage),
        ),
        [],
      );
      for (const after of [at(0), at(3), at(8), at(second), at(second + 60)])
        await check(id, after);
      // Milliseconds are optional in the time that agents send.
      await check(id, start.replace(".000Z", "Z"));

      const empty = await run();
      await check(empty, at(0));
      const foreign = await run();
      await evidence(foreign, "browser");
      await check(id, start);

      await pool.query(
        "INSERT INTO lux_evidence_retention(owner,days) VALUES($1,1)",
        [owner],
      );
      const old = await run({
        state: "completed",
        completedAt: "2026-01-01T00:00:00.000Z",
      });
      await evidence(old, "browser");
      await event(old, "Finished");
      const expired = await check(old, at(0));
      assert.deepEqual(expired.detail.evidence, []);
      assert.equal(expired.detail.events.length, 1);
    } finally {
      t.mock.restoreAll();
      await pool.end();
      await db.close();
    }
  },
);
