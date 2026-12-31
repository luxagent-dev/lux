// Failures: opening a bug asks the database one question after another when none
// needs the answer before it; the page loses its fix status, its deploy setting,
// its activity or its duplicates; a stranger can open it; a missing bug isn't a
// 404.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { Client } from "pg";
import { performanceDatabase } from "./performance-database.ts";
import { hostedAPI } from "../src/hosted-api.ts";
import { database, PostgresStore } from "../src/postgres.ts";

test(
  "opening a bug asks what it can at the same time",
  { timeout: 120000 },
  async (t) => {
    const db = await performanceDatabase();
    Object.assign(process.env, {
      DATABASE_URL: db.url,
      APP_ORIGIN: "https://lux.test",
      LUX_CSRF_SECRET: "open-bug-secret-value-1234567890123456",
      LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
    });
    const pool = database();
    const person = () => `clerk:user_${randomUUID().replaceAll("-", "")}`;
    const owner = person();
    const now = new Date().toISOString();
    const save = async (kind: string, data: object) => {
      const id = randomUUID();
      await pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,$2,$3,$4)",
        [owner, kind, id, { id, createdAt: now, ...data }],
      );
      return id;
    };
    const open = (id: string, actor = owner) =>
      hostedAPI(
        new Request(`https://lux.test/api/findings/${id}/queue`),
        actor,
        undefined,
        new PostgresStore(actor, pool),
      );
    try {
      const projectId = await save("project", {
        name: "Shop",
        origin: "https://shop.test",
      });
      const agentId = await save("agent", { projectId, name: "Tester" });
      const runId = await save("run", {
        agentId,
        state: "completed",
        snapshot: { project: { id: projectId }, agent: { id: agentId } },
      });
      const bug = (data: object = {}) =>
        save("finding", {
          runId,
          projectId,
          title: "The cart is empty",
          severity: "high",
          status: "confirmed",
          surface: "https://shop.test/",
          expected: "e",
          actual: "a",
          basis: "b",
          steps: "Open the cart",
          evidenceIds: [],
          fingerprint: "f".repeat(64),
          ...data,
        });
      const id = await bug({
        fixRequest: { requestedAt: now, requestedBy: owner.slice(6) },
      });
      const copy = await bug({ status: "duplicate", duplicateOf: id });
      await open(id);

      // Hold questions for a moment, then answer all of them. Each time is a wait.
      await Promise.all(Array.from({ length: 4 }, () => open(id)));
      let waits = 0,
        held: (() => void)[] = [];
      const hold = () =>
        new Promise<void>((resolve) => {
          held.push(resolve);
          if (held.length > 1) return;
          setTimeout(() => {
            waits++;
            const ready = held;
            held = [];
            for (const answer of ready) answer();
          }, 40);
        });
      const query = Client.prototype.query;
      t.mock.method(Client.prototype, "query", async function (
        this: Client,
        ...args: unknown[]
      ) {
        await hold();
        return Reflect.apply(query, this, args);
      } as unknown as typeof query);
      const response = await open(id);
      t.mock.restoreAll();
      assert.equal(response.status, 200);
      const page = await response.json();
      assert.equal(page.finding.id, id);
      assert.equal(page.finding.projectName, "Shop");
      assert.equal(page.finding.occurrenceCount, 2);
      assert(page.fixStatus, "the fix status is missing");
      assert.equal(page.fixDeploys, false);
      assert(page.workflow.length);
      assert.deepEqual(
        page.groupingFindings.map((item: { id: string }) => item.id).sort(),
        [id, copy].sort(),
      );
      assert(waits <= 5, `${waits} waits`);
      await assert.rejects(open(id, person()), { status: 404 });
      await assert.rejects(open(randomUUID()), { status: 404 });
    } finally {
      t.mock.restoreAll();
      await pool.end();
      await db.close();
    }
  },
);
