// Failure modes: a password change that started before a newer sign-in change
// replaces it, or gives its browser a session.
import assert from "node:assert/strict";
import { randomBytes, randomUUID, scryptSync } from "node:crypto";
import test from "node:test";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { UserError } from "../src/domain.ts";
import { changePassword, readSession } from "../src/local-accounts.ts";
import { database } from "../src/postgres.ts";

const hash = (password: string) => {
  const salt = randomBytes(16);
  const key = scryptSync(password, salt, 32, { N: 1024, r: 8, p: 1 });
  return `scrypt$1024$8$1$${salt.toString("base64url")}$${key.toString("base64url")}`;
};

test(
  "a password change stops when the account changed after it started",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const url = new URL(process.env.LUX_TEST_DATABASE_URL!);
    assert.match(url.pathname, /^\/lux_test_[a-z0-9_]+$/);
    const admin = new Pool({ connectionString: url.href });
    const schema = `password_race_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE SCHEMA ${schema}`);
    url.searchParams.set("options", `-c search_path=${schema}`);
    url.searchParams.set("application_name", schema);
    Object.assign(process.env, {
      DATABASE_URL: url.href,
      LUX_IDENTITY: "local",
      LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
      LUX_OWNER_EMAIL: "owner@example.test",
      LUX_OWNER_PASSWORD: "fixture-owner-password",
    });
    delete process.env.LUX_REQUIRE_SSO;
    const pool = database();
    t.after(async () => {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    });
    await migrate(pool);

    const id = randomUUID();
    const original = "fixture-first-password";
    await pool.query(
      "INSERT INTO lux_local_people(id,email,password_hash,sign_in_revision) VALUES($1,$2,$3,$4)",
      [id, "member@example.test", hash(original), randomUUID()],
    );
    const saved = async () =>
      (
        await pool.query(
          "SELECT password_hash,sign_in_revision FROM lux_local_people WHERE id=$1",
          [id],
        )
      ).rows[0];

    // A newer change holds the row until this older request is ready to save.
    const newer = {
      hash: hash("fixture-newer-password"),
      revision: randomUUID(),
    };
    const other = await admin.connect();
    try {
      await other.query("BEGIN");
      await other.query(
        `UPDATE ${schema}.lux_local_people SET password_hash=$2,sign_in_revision=$3 WHERE id=$1`,
        [id, newer.hash, newer.revision],
      );
      const older = changePassword(id, original, "fixture-older-password").then(
        () => undefined,
        (error: unknown) => error,
      );
      let waiting = false;
      for (let attempt = 0; attempt < 500 && !waiting; attempt++) {
        waiting = !!(
          await admin.query(
            "SELECT 1 FROM pg_stat_activity WHERE application_name=$1 AND wait_event_type='Lock'",
            [schema],
          )
        ).rowCount;
        if (!waiting) await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert(waiting, "The older request never reached its save.");
      await other.query("COMMIT");
      const error = await older;
      assert(error instanceof UserError, "The older request must be refused.");
      assert.equal(error.status, 409);
    } finally {
      await other.query("ROLLBACK");
      other.release();
    }
    assert.deepEqual(await saved(), {
      password_hash: newer.hash,
      sign_in_revision: newer.revision,
    });

    // Without a competing change, the new session works.
    const session = await changePassword(
      id,
      "fixture-newer-password",
      "fixture-latest-password",
    );
    assert.equal((await readSession(session.value))?.personId, id);
    assert.notEqual((await saved()).sign_in_revision, newer.revision);
  },
);
