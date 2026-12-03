import type { Pool, PoolClient } from "pg";
import { ensure } from "./domain.ts";

// The runtime role stores these as well as the client sending them, because a
// pooler can drop client startup options. An abandoned transaction keeps its
// account or dispatch lock until the server ends the session. The dispatcher
// holds its lock transaction idle for a whole pass, which the 60-second
// function limit bounds, so the idle limit stays well above that.
export const databaseTimeouts = {
  statementMs: 10000,
  idleInTransactionMs: 120000,
};

const checks = new WeakMap<Pool, Promise<void>>();
const identifier = (value: string) => {
  ensure(
    /^[a-z][a-z0-9_]{0,62}$/.test(value),
    "Invalid database role or schema name.",
  );
  return `"${value}"`;
};

async function privileged(
  connection: Pool | PoolClient,
  name: string,
  schema: string,
) {
  const row = (
    await connection.query(
      `SELECT
    r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls
    OR has_schema_privilege(r.oid,$2,'CREATE')
    OR COALESCE(has_table_privilege(r.oid,to_regclass('public.lux_migrations'),'INSERT,UPDATE,DELETE'),false)
    OR EXISTS(SELECT 1 FROM pg_namespace n WHERE n.nspname=$2 AND pg_has_role(r.oid,n.nspowner,'MEMBER'))
    OR EXISTS(SELECT 1 FROM pg_database d WHERE d.datname=current_database() AND pg_has_role(r.oid,d.datdba,'MEMBER'))
    OR EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$2 AND pg_has_role(r.oid,c.relowner,'MEMBER'))
    OR EXISTS(SELECT 1 FROM pg_roles inherited WHERE pg_has_role(r.oid,inherited.oid,'MEMBER') AND
      (inherited.rolsuper OR inherited.rolcreatedb OR inherited.rolcreaterole OR inherited.rolreplication OR inherited.rolbypassrls)) AS unsafe
    FROM pg_roles r WHERE r.rolname=$1`,
      [name, schema],
    )
  ).rows[0];
  return !row || row.unsafe !== false;
}

export async function requireRestrictedDatabase(pool: Pool) {
  let check = checks.get(pool);
  if (!check) {
    check = (async () => {
      const name = (await pool.query("SELECT current_user AS name")).rows[0]
        .name;
      ensure(
        !(await privileged(pool, name, "public")),
        "Runtime database credentials have migration privileges. Configure a restricted runtime role.",
        503,
      );
    })();
    checks.set(pool, check);
  }
  try {
    await check;
  } catch (error) {
    checks.delete(pool);
    throw error;
  }
}

export async function provisionRuntimeRole(
  client: PoolClient,
  input: { name: string; password: string },
) {
  const role = identifier(input.name);
  ensure(
    input.password.length >= 32 && input.password.length <= 200,
    "Use a runtime database password of 32 to 200 characters.",
  );
  await client.query("BEGIN");
  try {
    ensure(
      (
        await client.query(
          "SELECT to_regclass('public.lux_migrations') AS ledger",
        )
      ).rows[0]?.ledger,
      "Apply Lux database migrations before provisioning runtime credentials.",
    );
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
      `lux-runtime-role:${input.name}`,
    ]);
    const exists = (
      await client.query("SELECT 1 FROM pg_roles WHERE rolname=$1", [
        input.name,
      ])
    ).rowCount;
    if (exists)
      ensure(
        !(await privileged(client, input.name, "public")),
        "Refusing to repurpose an unsafe or privileged database role.",
      );
    // A non-superuser owner may create a restricted role, but cannot restate
    // superuser-only attributes in ALTER ROLE. Existing roles were checked above.
    const statement = exists
      ? "ALTER ROLE %I LOGIN NOINHERIT PASSWORD %L"
      : "CREATE ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT PASSWORD %L";
    const sql = (
      await client.query(
        `SELECT format('${statement}',$1::text,$2::text) AS sql`,
        [input.name, input.password],
      )
    ).rows[0].sql;
    await client.query(sql);
    const db = (await client.query("SELECT current_database() AS name")).rows[0]
      .name;
    const quotedDatabase = `"${String(db).replaceAll('"', '""')}"`;
    await client.query(`REVOKE CREATE ON SCHEMA public FROM PUBLIC;
      GRANT CONNECT ON DATABASE ${quotedDatabase} TO ${role};
      GRANT USAGE ON SCHEMA public TO ${role};
      GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public TO ${role};
      REVOKE INSERT,UPDATE,DELETE ON public.lux_migrations FROM ${role};
      GRANT USAGE,SELECT ON ALL SEQUENCES IN SCHEMA public TO ${role};
      ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT,INSERT,UPDATE,DELETE ON TABLES TO ${role};
      ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE,SELECT ON SEQUENCES TO ${role};
      ALTER ROLE ${role} SET statement_timeout = ${databaseTimeouts.statementMs};
      ALTER ROLE ${role} SET idle_in_transaction_session_timeout = ${databaseTimeouts.idleInTransactionMs};`);
    ensure(
      !(await privileged(client, input.name, "public")),
      "Runtime database role still has migration privileges.",
    );
    await client.query("COMMIT");
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      /* Preserve the setup failure. */
    }
    throw error;
  }
}
