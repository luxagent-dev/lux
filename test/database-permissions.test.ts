// Failures: runtime credentials own tables, bypass tenant policy, create roles,
// or inherit elevated access; migrations accidentally use runtime credentials;
// grants omit triggers/sequences or future tables; setup changes another role;
// restarting local services restores owner credentials or changes the password.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { performanceDatabase } from "./performance-database.ts";
import {
  provisionBackupRole,
  provisionRuntimeRole,
  requireRestrictedDatabase,
} from "../src/database-permissions.ts";
import { database, migrationDatabase, PostgresStore } from "../src/postgres.ts";
import { projectSchema } from "../src/domain.ts";
import { migrate } from "../scripts/migrate.ts";
import { localEnvironment } from "../scripts/local.ts";
import { execFile } from "node:child_process";
import { promisify, parseEnv } from "node:util";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test(
  "backup provisioning rejects effective sequence writes and allows SELECT",
  { timeout: 30000 },
  async () => {
    const db = await performanceDatabase({ isolation: "database" });
    const name = `lux_backup_${randomUUID().replaceAll("-", "")}`;
    const group = `${name}_group`;
    const password = randomBytes(32).toString("hex");
    const sequence = "public.lux_backup_permission_seq";
    const client = await db.pool.connect();
    const provision = () => provisionBackupRole(client, { name, password });
    try {
      await client.query(`CREATE ROLE ${name} NOLOGIN NOINHERIT;
        CREATE ROLE ${group} NOLOGIN;
        CREATE SEQUENCE ${sequence};
        -- PostgreSQL 14 and older let every role create tables here.
        REVOKE CREATE ON SCHEMA public FROM PUBLIC`);
      // PostgreSQL 16 added the membership options. Before it, this NOINHERIT
      // login reaches the group's grants only through SET ROLE.
      const version = Number(
        (await client.query("SHOW server_version_num")).rows[0]
          .server_version_num,
      );
      const memberships =
        version >= 160000
          ? [" WITH INHERIT TRUE, SET FALSE", " WITH INHERIT FALSE, SET TRUE"]
          : [""];
      for (const [privilege, grantee, membership] of [
        ["UPDATE", name],
        ["USAGE", name],
        ["UPDATE", "PUBLIC"],
        ...memberships.flatMap((options) => [
          ["UPDATE", group, options],
          ["USAGE", group, options],
        ]),
      ]) {
        if (membership !== undefined)
          await client.query(`GRANT ${group} TO ${name}${membership}`);
        await client.query(
          `GRANT ${privilege} ON SEQUENCE ${sequence} TO ${grantee}`,
        );
        await assert.rejects(
          provision(),
          /backup database role can still change data/i,
        );
        await client.query(
          `REVOKE ${privilege} ON SEQUENCE ${sequence} FROM ${grantee}`,
        );
        if (membership !== undefined)
          await client.query(`REVOKE ${group} FROM ${name}`);
      }
      const login = () =>
        client.query("SELECT rolcanlogin FROM pg_roles WHERE rolname=$1", [
          name,
        ]);
      assert.equal((await login()).rows[0].rolcanlogin, false);
      await provision();
      assert.equal((await login()).rows[0].rolcanlogin, true);
      const privileges = await client.query(
        `SELECT has_sequence_privilege($1,$2,'SELECT') AS readable,
                has_sequence_privilege($1,$2,'USAGE,UPDATE') AS writable`,
        [name, sequence],
      );
      assert.deepEqual(privileges.rows[0], { readable: true, writable: false });
    } finally {
      try {
        await client.query(`DROP OWNED BY ${name}, ${group};
          DROP ROLE ${name}, ${group}`);
      } finally {
        client.release();
        await db.close();
      }
    }
  },
);

test(
  "a non-superuser migration owner can repeat private CLI provisioning",
  { timeout: 30000 },
  async () => {
    const db = await performanceDatabase({ isolation: "database" });
    const suffix = randomUUID().replaceAll("-", "");
    const ownerName = `lux_migrate_${suffix}`,
      role = `lux_cli_${suffix}`,
      dbName = `lux_test_permission_${suffix}`;
    const ownerPassword = randomBytes(32).toString("hex");
    const root = await mkdtemp(join(tmpdir(), "lux-runtime-role-"));
    const output = join(root, "runtime.env");
    const ownerUrl = new URL(db.url);
    ownerUrl.username = "";
    ownerUrl.password = "";
    ownerUrl.searchParams.set("user", ownerName);
    ownerUrl.searchParams.set("password", ownerPassword);
    const sslmode = ownerUrl.searchParams.get("sslmode") ?? "disable";
    ownerUrl.searchParams.set("sslmode", sslmode);
    ownerUrl.pathname = `/${dbName}`;
    const controlUrl = new URL(db.url);
    controlUrl.pathname = `/${dbName}`;
    let owner: Pool | undefined,
      runtime: Pool | undefined,
      control: Pool | undefined;
    const command = () =>
      promisify(execFile)(
        process.execPath,
        [
          new URL("../scripts/provision-database.ts", import.meta.url).pathname,
          "--output",
          output,
          "--role",
          role,
        ],
        {
          env: {
            ...process.env,
            LUX_MIGRATION_DATABASE_URL: ownerUrl.toString(),
          },
        },
      );
    try {
      await db.pool.query(
        `CREATE ROLE ${ownerName} LOGIN CREATEROLE PASSWORD '${ownerPassword}'`,
      );
      await db.pool.query(`CREATE DATABASE ${dbName} OWNER ${ownerName}`);
      owner = new Pool({ connectionString: ownerUrl.toString(), max: 1 });
      control = new Pool({ connectionString: controlUrl.toString(), max: 1 });
      await migrate(owner);
      const first = await command();
      const value = await readFile(output, "utf8");
      const saved = parseEnv(value).LUX_RUNTIME_DATABASE_URL!;
      const runtimeUrl = new URL(saved);
      const password = runtimeUrl.password;
      assert.equal(runtimeUrl.searchParams.get("sslmode"), sslmode);
      assert(!runtimeUrl.searchParams.has("user"));
      assert(!runtimeUrl.searchParams.has("password"));
      assert(!value.includes(ownerPassword));
      assert(!first.stdout.includes(password));
      assert(!first.stderr.includes(password));
      assert.equal((await stat(output)).mode & 0o777, 0o600);
      await command();
      assert.equal(await readFile(output, "utf8"), value);
      runtimeUrl.searchParams.set("password", ownerPassword);
      const unsafe = `LUX_RUNTIME_DATABASE_URL=${JSON.stringify(runtimeUrl)}\n`;
      await writeFile(output, unsafe);
      await assert.rejects(command(), /unsupported URL options/);
      assert.equal(await readFile(output, "utf8"), unsafe);
      runtime = new Pool({ connectionString: saved, max: 1 });
      await requireRestrictedDatabase(runtime);
      // A pooler can drop client startup options. The role itself must still
      // end abandoned transactions so they cannot hold an account lock.
      const timeouts = (
        await runtime.query(
          "SELECT current_setting('idle_in_transaction_session_timeout') AS idle, current_setting('statement_timeout') AS statement",
        )
      ).rows[0];
      assert.deepEqual(timeouts, { idle: "2min", statement: "10s" });
      assert(
        (await runtime.query("SELECT count(*)::int n FROM lux_migrations"))
          .rows[0].n > 0,
      );
      await mkdir("test-results", { recursive: true });
      await writeFile(
        "test-results/database-provision-cli.json",
        JSON.stringify(
          {
            nonSuperuserOwner: true,
            provisioned: true,
            repeatedSetupPassed: true,
            passwordStable: true,
            privateFileMode: "600",
            secretNotPrinted: true,
            roleTimeouts: timeouts,
          },
          null,
          2,
        ),
      );
    } finally {
      if (runtime) await runtime.end();
      if (owner) await owner.end();
      if (control) {
        if (
          (
            await control.query("SELECT 1 FROM pg_roles WHERE rolname=$1", [
              role,
            ])
          ).rowCount
        )
          await control.query(`DROP OWNED BY ${role}`);
        await control.end();
      }
      await db.pool.query(`DROP DATABASE IF EXISTS ${dbName}`);
      await db.pool.query(`DROP ROLE IF EXISTS ${role}`);
      await db.pool.query(`DROP ROLE IF EXISTS ${ownerName}`);
      await db.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);

test(
  "runtime database credentials can save data but cannot migrate or elevate",
  { timeout: 30000 },
  async () => {
    const db = await performanceDatabase({ isolation: "database" });
    const name = `lux_runtime_${randomUUID().replaceAll("-", "")}`;
    const password = randomBytes(32).toString("hex");
    const runtimeUrl = new URL(db.url);
    runtimeUrl.username = name;
    runtimeUrl.password = password;
    const previous = { ...process.env };
    let runtime: Pool | undefined, migrations: Pool | undefined;
    const client = await db.pool.connect();
    try {
      await assert.rejects(
        requireRestrictedDatabase(db.pool),
        /runtime|privilege|restricted/i,
      );
      await provisionRuntimeRole(client, { name, password });
      await provisionRuntimeRole(client, { name, password });
      Object.assign(process.env, {
        DATABASE_URL: db.url,
        LUX_MIGRATION_DATABASE_URL: db.url,
        LUX_RUNTIME_DATABASE_URL: runtimeUrl.toString(),
      });

      runtime = database();
      migrations = migrationDatabase();
      await requireRestrictedDatabase(runtime);
      await assert.rejects(
        new PostgresStore("unsafe", db.pool).list("project"),
        /runtime|privilege|restricted/i,
      );
      const unavailableRuntime = new URL(runtimeUrl);
      unavailableRuntime.username = "missing_runtime_fixture";
      await promisify(execFile)(
        process.execPath,
        [new URL("../scripts/migrate.ts", import.meta.url).pathname],
        {
          env: {
            ...process.env,
            LUX_RUNTIME_DATABASE_URL: unavailableRuntime.toString(),
            LUX_MIGRATION_DATABASE_URL: db.url,
          },
        },
      );
      assert.notEqual(
        (await runtime.query("SELECT current_user AS name")).rows[0].name,
        (await migrations.query("SELECT current_user AS name")).rows[0].name,
      );
      const store = new PostgresStore("permission-fixture", runtime);
      const project = await store.insert(
        "project",
        projectSchema.parse({ name: "Target", origin: "https://target.test" }),
      );
      await store.transaction(async () => {
        await store.update("project", project.id, { name: "Saved" });
      });
      assert.equal((await store.get("project", project.id)).name, "Saved");
      const denied = (error: unknown) =>
        (error as { code?: string }).code === "42501";
      for (const sql of [
        "DELETE FROM lux_migrations",
        "CREATE TABLE public.lux_escape(value text)",
        "ALTER TABLE lux_records ADD COLUMN escape text",
        "TRUNCATE lux_records",
        `ALTER ROLE ${name} BYPASSRLS`,
        `SET ROLE ${new URL(db.url).username}`,
      ])
        await assert.rejects(runtime.query(sql), denied);
      await migrations.query(
        "CREATE TABLE public.lux_future_permission(id bigserial PRIMARY KEY,value text)",
      );
      await runtime.query(
        "INSERT INTO lux_future_permission(value) VALUES('saved')",
      );
      assert.equal(
        (
          await runtime.query(
            "SELECT count(*)::int n FROM lux_future_permission",
          )
        ).rows[0].n,
        1,
      );
      await migrate(migrations);
      // Provisioning must refuse to repurpose the migration owner as a runtime role.
      await assert.rejects(
        provisionRuntimeRole(client, {
          name: new URL(db.url).username,
          password,
        }),
        /unsafe|privilege|owner/i,
      );
      const local = {
        instance: "lux-local-0123456789abcdef",
        appPort: 3100,
        databasePort: 54321,
        storagePort: 59000,
        password: "local-secret",
        encryptionKey: "local",
        csrf: "local",
        cron: "local",
        storageKey: "local",
      };
      delete process.env.VERCEL;
      const first = localEnvironment(local),
        second = localEnvironment(local);
      assert.equal(
        first.LUX_RUNTIME_DATABASE_URL,
        second.LUX_RUNTIME_DATABASE_URL,
      );
      assert.notEqual(
        new URL(first.LUX_RUNTIME_DATABASE_URL).password,
        new URL(first.LUX_MIGRATION_DATABASE_URL).password,
      );
      assert.equal(new URL(first.DATABASE_URL).username, "lux_runtime");
      await mkdir("test-results", { recursive: true });
      await writeFile(
        "test-results/database-permissions.json",
        JSON.stringify(
          {
            command: "node --test test/database-permissions.test.ts",
            runtimeCrudPassed: true,
            privilegeEscalationDenied: true,
            ddlDenied: true,
            truncationDenied: true,
            futureTableAndSequenceGrantsPassed: true,
            migrationCredentialsSeparate: true,
            idempotentProvisioningPassed: true,
            localCredentialsStableAndSeparate: true,
          },
          null,
          2,
        ),
      );
    } finally {
      client.release();
      if (runtime) await runtime.end();
      if (migrations) await migrations.end();
      await db.pool.query(`DROP OWNED BY ${name}`);
      await db.pool.query(`DROP ROLE IF EXISTS ${name}`);
      await db.close();
      for (const key of Object.keys(process.env))
        if (!(key in previous)) delete process.env[key];
      Object.assign(process.env, previous);
    }
  },
);
