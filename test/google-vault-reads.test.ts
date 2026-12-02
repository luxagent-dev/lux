// Failures: vault recovery decrypts unrelated session history; owner or partial
// metadata filtering is lost; duplicate vaults disappear; memory/SQL diverge.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { PostgresStore } from "../src/postgres.ts";
import {
  postgresGoogleJournal,
  memoryGoogleJournal,
} from "../src/google-journal.ts";
import { GoogleAgentsAPI } from "../src/google-provider.ts";
import { migrate } from "../scripts/migrate.ts";

test(
  "vault recovery reads only vault records from its own account",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async () => {
    const url = new URL(process.env.LUX_TEST_DATABASE_URL!);
    assert.match(url.pathname, /^\/lux_test_/);
    const admin = new Pool({ connectionString: url.href });
    const schema = "vault_reads_" + randomUUID().replaceAll("-", "");
    await admin.query(`CREATE SCHEMA ${schema}`);
    url.searchParams.set("options", "-c search_path=" + schema);
    const pool = new Pool({ connectionString: url.href });
    process.env.LUX_ENCRYPTION_KEY = randomBytes(32).toString("base64");
    const store = new PostgresStore("vault-probe", pool);
    try {
      await migrate(pool);
      const journal = postgresGoogleJournal(store);
      const api = new GoogleAgentsAPI("synthetic", journal);
      const first = await api.vaultCreate({
        name: "one",
        metadata: { lux_run: "run", lux_attempt: "attempt" },
      });
      const second = await api.vaultCreate({
        name: "two",
        metadata: { lux_attempt: "attempt", lux_run: "run" },
      });
      assert.notEqual(first.id, second.id);
      await pool.query(
        "INSERT INTO lux_google_journal(owner,id,value,revision) VALUES($1,'luxg_unrelated','not encrypted session history',1),('other',$2,'not our vault',1)",
        [store.owner, first.id],
      );
      let rowsRead = 0;
      const query = store.query.bind(store);
      store.query = async (sql, values) => {
        const result = await query(sql, values);
        if (sql.startsWith("SELECT id,value FROM lux_google_journal"))
          rowsRead += result.rows.length;
        return result;
      };
      const result = await api.vaultList({
        metadata: { lux_run: "run" },
        limit: 100,
      });
      assert.deepEqual(
        new Set(result.data.map((v) => v.id)),
        new Set([first.id, second.id]),
      );
      assert.equal(rowsRead, 2);
      assert.equal(
        (await api.vaultList({ metadata: { lux_run: "other" }, limit: 100 }))
          .data.length,
        0,
      );
      await mkdir("test-results", { recursive: true });
      await writeFile(
        "test-results/google-vault-reads.json",
        JSON.stringify({
          command: "node --test test/google-vault-reads.test.ts",
          matchingVaults: result.data.length,
          vaultRowsRead: 2,
          unrelatedSessionDecoded: false,
        }) + "\n",
      );
    } finally {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  },
);

test("memory journal preserves kind and metadata selection", async () => {
  const journal = memoryGoogleJournal();
  await journal.save({
    id: "luxgv_one",
    kind: "vault",
    revision: 0,
    metadata: { run: "one" },
  });
  await journal.save({
    id: "luxg_one",
    kind: "session",
    revision: 0,
    metadata: { run: "one" },
  });
  assert.deepEqual(
    (await journal.list({ run: "one" }, "vault")).map((r) => r.kind),
    ["vault"],
  );
  assert.equal((await journal.list({ run: "one" })).length, 2);
});
