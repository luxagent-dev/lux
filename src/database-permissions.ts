import type { Pool, PoolClient } from "pg";
import { ensure } from "./domain.ts";

// The runtime role stores these as well as the client sending them, because a
// pooler can drop client startup options. An abandoned transaction keeps its
// account or dispatch lock until the server ends the session. The dispatcher
// holds its lock transaction idle for a whole pass, which the 75-second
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
  return row?.unsafe !== false;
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

// Neon's pooled host adds "-pooler" to the endpoint name. The pooler cannot
// share a dump's snapshot, so backups connect to the endpoint directly.
export function directDatabaseUrl(value: string) {
  const url = new URL(value);
  const [endpoint, ...domain] = url.hostname.split(".");
  if (endpoint?.endsWith("-pooler") && url.hostname.endsWith(".neon.tech"))
    url.hostname = [endpoint.slice(0, -"-pooler".length), ...domain].join(".");
  return url.toString();
}

type RoleAccess = "runtime" | "backup";
const roleGrants: Record<RoleAccess, (role: string) => string> = {
  runtime: (role) => `
      GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public TO ${role};
      REVOKE INSERT,UPDATE,DELETE ON public.lux_migrations FROM ${role};
      GRANT USAGE,SELECT ON ALL SEQUENCES IN SCHEMA public TO ${role};
      ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT,INSERT,UPDATE,DELETE ON TABLES TO ${role};
      ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE,SELECT ON SEQUENCES TO ${role};
      ALTER ROLE ${role} SET statement_timeout = ${databaseTimeouts.statementMs};
      ALTER ROLE ${role} SET idle_in_transaction_session_timeout = ${databaseTimeouts.idleInTransactionMs};`,
  // The backup holds one read-only snapshot open while pg_dump runs, so its
  // idle limit covers the whole 30-minute backup job.
  backup: (role) => `
      GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${role};
      GRANT SELECT ON ALL SEQUENCES IN SCHEMA public TO ${role};
      ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO ${role};
      ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON SEQUENCES TO ${role};
      ALTER ROLE ${role} SET default_transaction_read_only = on;
      ALTER ROLE ${role} SET statement_timeout = '15min';
      ALTER ROLE ${role} SET idle_in_transaction_session_timeout = '30min';`,
};

async function writesData(client: PoolClient, name: string) {
  return !!(
    await client.query(
      // A sequence can be advanced with USAGE or UPDATE. Check both the
      // login's effective grants and grants reachable through SET ROLE. Before
      // PostgreSQL 16 every member of a role may use SET ROLE.
      `SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
       WHERE n.nspname='public' AND CASE
         WHEN c.relkind IN ('r','p') THEN has_table_privilege($1,c.oid,'INSERT,UPDATE,DELETE,TRUNCATE')
         WHEN c.relkind='S' THEN has_sequence_privilege($1,c.oid,'USAGE,UPDATE')
           OR EXISTS(SELECT 1 FROM pg_roles r WHERE pg_has_role($1,r.oid,
               CASE WHEN current_setting('server_version_num')::int>=160000 THEN 'SET' ELSE 'MEMBER' END)
             AND has_sequence_privilege(r.oid,c.oid,'USAGE,UPDATE'))
         ELSE false
       END LIMIT 1`,
      [name],
    )
  ).rowCount;
}

export async function provisionRuntimeRole(
  client: PoolClient,
  input: { name: string; password: string },
) {
  await provisionRole(client, input, "runtime");
}

// Read-only credentials for the weekly backup: a leaked backup URL can read
// data but cannot change it.
export async function provisionBackupRole(
  client: PoolClient,
  input: { name: string; password: string },
) {
  await provisionRole(client, input, "backup");
}

async function provisionRole(
  client: PoolClient,
  input: { name: string; password: string },
  access: RoleAccess,
) {
  const role = identifier(input.name);
  ensure(
    input.password.length >= 32 && input.password.length <= 200,
    "Use a database role password of 32 to 200 characters.",
  );
  await client.query("BEGIN");
  try {
    ensure(
      (
        await client.query(
          "SELECT to_regclass('public.lux_migrations') AS ledger",
        )
      ).rows[0]?.ledger,
      "Apply Lux database migrations before provisioning database roles.",
    );
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
      `lux-${access}-role:${input.name}`,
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
      GRANT USAGE ON SCHEMA public TO ${role};${roleGrants[access](role)}`);
    ensure(
      !(await privileged(client, input.name, "public")),
      `${access === "backup" ? "Backup" : "Runtime"} database role still has migration privileges.`,
    );
    if (access === "backup")
      ensure(
        !(await writesData(client, input.name)),
        "Backup database role can still change data.",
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
