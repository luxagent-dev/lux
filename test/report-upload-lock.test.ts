// Failures: saving a report uploads its findings one after another while the
// account is locked, so everyone else in it waits for storage; a finding loses
// its report text or gets another's; order changes; a report that is saved again
// uploads again or leaves files behind; a failed upload or a rejected save keeps
// files or saves some of the findings.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { S3Client } from "@aws-sdk/client-s3";
import { Client } from "pg";
import { enterpriseStorage } from "./enterprise-storage.ts";
import { performanceDatabase } from "./performance-database.ts";
import { agentSchema, projectSchema, type Run } from "../src/domain.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { saveAutonomousFindings } from "../src/autonomous-findings.ts";

test(
  "a report uploads its findings together before it locks the account",
  { timeout: 120000 },
  async (t) => {
    const db = await performanceDatabase();
    const storage = await enterpriseStorage();
    process.env.DATABASE_URL = db.url;
    process.env.LUX_ENCRYPTION_KEY = randomBytes(32).toString("base64");
    // With this set, every database write also saves a time to storage.
    delete process.env.CRON_SECRET;
    const pool = database();
    const store = new PostgresStore(`clerk:user_${randomUUID()}`, pool);
    const bug = (name: string) => ({
      severity: "medium",
      title: `${name} fails`,
      surface: `https://shop.test/${name}`,
      impact: "Customers cannot buy.",
      expected: "The page opens.",
      actual: `${name} shows an error.`,
      steps: `Open ${name}.`,
      suggestedFix: "Repair the page.",
      evidence: `HTTP 500 on ${name}`,
    });
    const report = (...names: string[]) =>
      JSON.stringify({ findings: names.map(bug), blockers: [] });
    const count = async () =>
      (
        await pool.query(
          "SELECT count(*)::int AS n FROM lux_records WHERE owner=$1 AND kind IN ('finding','evidence')",
          [store.owner],
        )
      ).rows[0].n as number;
    try {
      const project = await store.insert(
        "project",
        projectSchema.parse({ name: "Shop", origin: "https://shop.test" }),
      );
      const agent = await store.insert(
        "agent",
        agentSchema.parse({
          projectId: project.id,
          name: "Tester",
          maxFindings: 10,
        }),
      );
      const addRun = () =>
        store.insert("run", {
          state: "running",
          phase: "explore",
          agentId: agent.id,
          snapshot: { project, agent },
        } as unknown as Run);

      const locked = new Set<Client>();
      const query = Client.prototype.query;
      t.mock.method(Client.prototype, "query", function (
        this: Client,
        ...args: unknown[]
      ) {
        const text = String((args[0] as { text?: string })?.text ?? args[0]);
        if (text === "BEGIN") locked.add(this);
        if (/^(COMMIT|ROLLBACK)/.test(text)) locked.delete(this);
        return Reflect.apply(query, this, args);
      } as typeof query);
      let open = 0,
        most = 0,
        uploads = 0,
        whileLocked = 0,
        refuse = "";
      const send = S3Client.prototype.send;
      t.mock.method(S3Client.prototype, "send", async function (
        this: S3Client,
        ...args: Parameters<typeof send>
      ) {
        if (args[0].constructor.name !== "PutObjectCommand")
          return send.apply(this, args);
        const number = ++uploads;
        if (locked.size) whileLocked++;
        most = Math.max(most, ++open);
        try {
          await new Promise((resolve) => setTimeout(resolve, 20));
          if (refuse === String(number)) throw new Error("Storage is down.");
          return await (send.apply(this, args) as unknown as Promise<unknown>);
        } finally {
          open--;
        }
      } as typeof send);

      const names = ["cart", "checkout", "search", "account", "orders", "help"];
      const run = await addRun();
      const saved = await saveAutonomousFindings(
        store,
        run,
        report(...names),
        [],
      );
      assert.equal(uploads, 6);
      assert.equal(whileLocked, 0, `${whileLocked} uploads held the lock`);
      assert(most > 1 && most <= 8, `${most} uploads at once`);
      assert.deepEqual(
        saved.map((finding) => finding.title),
        names.map((name) => `${name} fails`),
      );
      for (const [index, finding] of saved.entries()) {
        const evidence = await store.get(
          "evidence",
          finding.evidenceIds.at(-1)!,
        );
        assert.equal(evidence.kind, "agent_report");
        assert.equal(evidence.observation.body, `HTTP 500 on ${names[index]}`);
      }
      assert.equal(storage.objects.size, 6);

      // The same report again, as after a lost answer.
      uploads = 0;
      assert.deepEqual(
        await saveAutonomousFindings(store, run, report(...names), []),
        [],
      );
      assert.equal(uploads, 0);
      assert.equal(storage.objects.size, 6);

      // One upload fails: nothing is saved and nothing is left behind.
      const before = await count();
      const next = await addRun();
      uploads = 0;
      refuse = "2";
      await assert.rejects(
        saveAutonomousFindings(store, next, report("one", "two", "three"), []),
      );
      refuse = "";
      assert.equal(await count(), before);
      assert.equal(storage.objects.size, 6);

      // The save fails after the uploads.
      const insert = PostgresStore.prototype.insert;
      let findings = 0;
      const broken = t.mock.method(PostgresStore.prototype, "insert", function (
        this: PostgresStore,
        ...args: Parameters<typeof insert>
      ) {
        if (args[0] === "finding" && ++findings === 1)
          throw new Error("The save failed.");
        return insert.apply(this, args);
      } as typeof insert);
      await assert.rejects(
        saveAutonomousFindings(store, next, report("four", "five"), []),
        /The save failed/,
      );
      broken.mock.restore();
      assert.equal(await count(), before);
      assert(storage.objects.size <= 7, "unused uploads were kept");
      assert.equal(
        (await saveAutonomousFindings(store, next, report("four"), [])).length,
        1,
      );
    } finally {
      t.mock.restoreAll();
      await storage.close();
      await pool.end();
      await db.close();
    }
  },
);
