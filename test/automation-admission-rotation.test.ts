// Failure cases: once more accounts enable automatic verification or fixes
// than one dispatch tick admits, the same accounts are chosen every tick and
// the rest never get automatic work; an account whose verification budget is
// spent is still chosen. PostgreSQL is real.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { database } from "../src/postgres.ts";
import { automationOwners } from "../src/dispatch.ts";

test(
  "automatic verification and fixes reach every eligible account in turn",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async () => {
    const url = process.env.LUX_TEST_DATABASE_URL!;
    assert.match(new URL(url).pathname, /^\/lux_test_[a-z0-9_]+$/);
    const schema = `rotation_${randomUUID().replaceAll("-", "")}`;
    const admin = new Pool({ connectionString: url });
    await admin.query(`CREATE SCHEMA ${schema}`);
    const isolated = new URL(url);
    isolated.searchParams.set("options", `-c search_path=${schema}`);
    process.env.DATABASE_URL = isolated.toString();
    const pool = database();
    try {
      await migrate(pool);
      const owners = Array.from(
        { length: 12 },
        (_, index) => `clerk:rotation_${index}_${randomUUID()}`,
      );
      for (const owner of owners)
        await pool.query(
          "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'project',$2,$3)",
          [
            owner,
            randomUUID(),
            {
              repairSettings: { enabled: true },
              verificationSettings: { enabled: true, totalBudgetCents: 100 },
              verificationReservedCents: 0,
            },
          ],
        );
      const spent = `clerk:rotation_spent_${randomUUID()}`;
      await pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'project',$2,$3)",
        [
          spent,
          randomUUID(),
          {
            verificationSettings: { enabled: true, totalBudgetCents: 100 },
            verificationReservedCents: 100,
          },
        ],
      );

      const coverage: Record<string, number> = {};
      for (const stage of ["verification", "repair"] as const) {
        const reached = new Set<string>();
        for (const tick of [41, 42]) {
          const chosen = await automationOwners(stage, tick);
          assert.equal(chosen.length, 10);
          assert.equal(new Set(chosen).size, 10);
          assert(!chosen.includes(spent));
          for (const owner of chosen) reached.add(owner);
        }
        assert.deepEqual([...reached].sort(), [...owners].sort());
        coverage[stage] = reached.size;
      }
      assert.deepEqual(
        await automationOwners("repair", 7),
        await automationOwners("repair", 7),
      );

      await mkdir("test-results/automation-admission-rotation", {
        recursive: true,
      });
      await writeFile(
        "test-results/automation-admission-rotation/receipt.json",
        JSON.stringify(
          {
            passed: true,
            eligibleAccounts: owners.length,
            accountsPerTick: 10,
            ticks: 2,
            reachedInTwoTicks: coverage,
            spentBudgetExcluded: true,
          },
          null,
          2,
        ),
      );
    } finally {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  },
);
