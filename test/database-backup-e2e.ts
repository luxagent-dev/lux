// End-to-end check of the weekly database backup against real PostgreSQL and
// an S3-compatible endpoint. Run: LUX_TEST_DATABASE_URL=... bun run test:backup
//
// Failures this must catch: a dump that cannot be restored is uploaded; the
// restored copy is missing rows or migrations; a dump of the wrong database is
// accepted; a backup overwrites an earlier one; a failed dump still uploads;
// the database password reaches the receipt or logs; the uploaded file does not
// restore on its own; a check database is left behind; a backup is uploaded
// without an Object Lock retention date, so a leaked or mistaken delete could
// remove it before its 35 days end; the provisioned backup role cannot read
// every table, or can write, so a leaked backup credential could change data.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID, randomBytes } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEnv, promisify } from "node:util";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { directDatabaseUrl } from "../src/database-permissions.ts";
import { seal, unseal } from "../src/secrets.ts";
process.env.LUX_ENCRYPTION_KEY = randomBytes(32).toString("base64");

const run = promisify(execFile);
const admin = new URL(process.env.LUX_TEST_DATABASE_URL || "");
assert.match(admin.pathname, /^\/lux_test_[a-z0-9_]+$/);
admin.password ||= "";
const restoreServer = new URL(admin);
if (process.env.LUX_TEST_BACKUP_SOCKET_DIR)
  restoreServer.searchParams.set(
    "host",
    process.env.LUX_TEST_BACKUP_SOCKET_DIR,
  );
const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
const names = {
  source: `lux_test_backup_source_${suffix}`,
  restored: `lux_test_backup_restored_${suffix}`,
};
const backupRole = `lux_backup_${suffix}`;
const url = (name: string) =>
  Object.assign(new URL(admin), { pathname: `/${name}` }).toString();
const control = new Pool({ connectionString: admin.toString(), max: 1 });

// A minimal S3 endpoint that keeps uploaded objects and honors If-None-Match.
const objects = new Map<string, Buffer>();
const retention = new Map<string, { mode: string; until: string }>();
const s3 = createServer((request, response) => {
  const chunks: Buffer[] = [];
  request.on("data", (chunk: Buffer) => chunks.push(chunk));
  request.on("end", () => {
    const key = decodeURIComponent(request.url!.split("?")[0]!);
    if (request.method !== "PUT") return response.writeHead(405).end();
    if (request.headers["if-none-match"] !== "*")
      return response.writeHead(400).end("If-None-Match is required");
    if (objects.has(key)) return response.writeHead(412).end();
    // S3 requires a checksum algorithm header for uploads with a retention date.
    const mode = String(request.headers["x-amz-object-lock-mode"] || "");
    const until = String(
      request.headers["x-amz-object-lock-retain-until-date"] || "",
    );
    if (!mode || !until)
      return response.writeHead(400).end("Object Lock retention is required");
    if (request.headers["x-amz-sdk-checksum-algorithm"] !== "SHA256")
      return response.writeHead(400).end("Checksum algorithm is required");
    const body = Buffer.concat(chunks);
    if (
      request.headers["x-amz-checksum-sha256"] !==
      createHash("sha256").update(body).digest("base64")
    )
      return response.writeHead(400).end("Checksum mismatch");
    objects.set(key, body);
    retention.set(key, { mode, until });
    response.writeHead(200, { etag: '"fixture"' }).end();
  });
});
await new Promise<void>((done) => s3.listen(0, "127.0.0.1", done));
const endpoint = `http://127.0.0.1:${(s3.address() as { port: number }).port}`;

const backup = (source: string) =>
  run(process.execPath, ["scripts/backup-database.mjs"], {
    env: {
      ...process.env,
      PATH: `${directory}:${process.env.PATH}`,
      LUX_BACKUP_DATABASE_URL: source,
      LUX_BACKUP_CHECK_SERVER_URL: restoreServer.toString(),
      S3_BUCKET: "lux-evidence",
      AWS_REGION: "us-east-1",
      AWS_ENDPOINT_URL_S3: endpoint,
      AWS_ACCESS_KEY_ID: "fixture",
      AWS_SECRET_ACCESS_KEY: "fixture",
    },
    timeout: 120000,
  });

const directory = await mkdtemp(join(tmpdir(), "lux-backup-e2e-"));
try {
  await control.query(`CREATE DATABASE ${names.source}`);
  const source = new Pool({ connectionString: url(names.source), max: 1 });
  const marker = randomUUID();
  const owner = `workspace:${randomUUID()}`,
    actor = `clerk:user_backup_${suffix}`,
    serviceId = randomUUID(),
    secret = randomUUID();
  try {
    await migrate(source);
    await source.query(
      "INSERT INTO lux_workspaces(owner,name,owner_actor) VALUES($1,'Restore drill',$2)",
      [owner, actor],
    );
    await source.query(
      "INSERT INTO lux_workspace_members(id,owner,actor,role) VALUES($1,$2,$3,'admin')",
      [randomUUID(), owner, actor],
    );
    await source.query(
      "INSERT INTO lux_workspace_service_accounts(id,owner,name,role,created_by) VALUES($1,$2,'CI','operator',$3)",
      [serviceId, owner, actor],
    );
    await source.query(
      "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
      [owner, seal(secret, `${owner}:openai`)],
    );

    for (let index = 0; index < 25; index++)
      await source.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'project',$2,$3)",
        [`backup:${marker}`, randomUUID(), { name: `Project ${index}` }],
      );
  } finally {
    await source.end();
  }

  // Back up through the read-only role the provisioning command creates.
  const roleFile = join(directory, "backup.env");
  const provisionUrl = new URL(url(names.source));
  provisionUrl.searchParams.set("user", decodeURIComponent(admin.username));
  provisionUrl.searchParams.set(
    "password",
    decodeURIComponent(admin.password) || "fixture",
  );
  provisionUrl.username = "";
  provisionUrl.password = "";
  const provision = () =>
    run(
      process.execPath,
      [
        "scripts/provision-database.ts",
        "--backup",
        "--output",
        roleFile,
        "--role",
        backupRole,
      ],
      {
        env: {
          ...process.env,
          LUX_MIGRATION_DATABASE_URL: "",
          DATABASE_URL: provisionUrl.toString(),
        },
      },
    );
  const provisioned = await provision();
  const saved = await readFile(roleFile, "utf8");
  const backupUrl = parseEnv(saved).LUX_BACKUP_DATABASE_URL!;
  assert.equal(new URL(backupUrl).username, backupRole);
  assert(!new URL(backupUrl).searchParams.has("user"));
  assert(!new URL(backupUrl).searchParams.has("password"));
  assert(
    !(provisioned.stdout + provisioned.stderr).includes(
      new URL(backupUrl).password,
    ),
  );
  assert.equal((await stat(roleFile)).mode & 0o777, 0o600);
  await provision();
  assert.equal(await readFile(roleFile, "utf8"), saved);
  // Neon's pooler cannot share the dump's snapshot, so save the direct host.
  assert.equal(
    directDatabaseUrl(
      "postgresql://lux:secret@ep-quiet-sun-a1b2c3-pooler.us-east-2.aws.neon.tech/lux?sslmode=require",
    ),
    "postgresql://lux:secret@ep-quiet-sun-a1b2c3.us-east-2.aws.neon.tech/lux?sslmode=require",
  );
  const reader = new Pool({ connectionString: backupUrl, max: 1 });
  try {
    const denied = (error: unknown) =>
      ["42501", "25006"].includes((error as { code?: string }).code || "");
    for (const sql of [
      "INSERT INTO lux_records(owner,kind,id,data) VALUES('x','project',gen_random_uuid(),'{}')",
      "BEGIN READ WRITE; DELETE FROM lux_records; COMMIT",
      "BEGIN READ WRITE; UPDATE lux_openai_keys SET value='x'; COMMIT",
      "BEGIN READ WRITE; TRUNCATE lux_records; COMMIT",
      "CREATE TABLE public.lux_escape(value text)",
    ]) {
      await assert.rejects(reader.query(sql), denied, sql);
      await reader.query("ROLLBACK").catch(() => {});
    }
  } finally {
    await reader.end();
  }

  // Check the actual arguments, then pass them on to the real tools.
  const tools = ["pg_dump", "pg_restore"];
  for (const tool of tools) {
    await writeFile(
      join(directory, tool),
      `#!/bin/sh
set -eu
for arg do
  case "$arg" in
    --dbname=*)
      case "$arg" in
        *://*:*@*|*password=*) echo "Unexpected password in ${tool} address" >&2; exit 1 ;;
      esac
      touch "$0.checked" ;;
  esac
done
PATH="\${PATH#*:}"
exec ${tool} "$@"
`,
      { mode: 0o700 },
    );
  }
  const { stdout, stderr } = await backup(backupUrl);
  for (const tool of tools) await stat(join(directory, tool + ".checked"));
  const receipt = JSON.parse(stdout);
  assert.equal(receipt.passed, true);
  assert.match(
    receipt.key,
    /^backups\/database\/\d{4}-\d{2}-\d{2}T[\d-]+Z\.dump$/,
  );
  assert.equal(receipt.tables.lux_records, 25);
  assert(receipt.schemaVersion > 0);
  assert.match(receipt.contentSha256.lux_records, /^[a-f0-9]{64}$/);
  assert.equal(
    receipt.verification,
    "schema, row counts and canonical row contents",
  );
  assert(!(stdout + stderr).includes(admin.password || "\0"));
  assert(!stdout.includes(admin.host));
  const uploaded = objects.get(`/lux-evidence/${receipt.key}`);
  assert(uploaded, "The backup was not uploaded.");
  assert.equal(uploaded.length, receipt.bytes);
  const lock = retention.get(`/lux-evidence/${receipt.key}`)!;
  assert.equal(lock.mode, "GOVERNANCE");
  const lockedDays =
    (Date.parse(lock.until) - Date.parse(receipt.startedAt)) / 86400000;
  assert(lockedDays >= 35 && lockedDays < 36, `Locked for ${lockedDays} days`);
  assert.equal(receipt.retainUntil, new Date(lock.until).toISOString());
  assert.equal(
    createHash("sha256").update(uploaded).digest("hex"),
    receipt.sha256,
  );

  // The uploaded file restores on its own, with the saved rows.
  const file = join(directory, "uploaded.dump");
  await writeFile(file, uploaded);
  await control.query(`CREATE DATABASE ${names.restored}`);
  await run("pg_restore", [
    "--exit-on-error",
    "--no-owner",
    "--no-privileges",
    `--dbname=${url(names.restored)}`,
    file,
  ]);
  const restored = new Pool({ connectionString: url(names.restored), max: 1 });
  try {
    const rows = await restored.query(
      "SELECT count(*)::int AS count FROM lux_records WHERE owner=$1",
      [`backup:${marker}`],
    );
    assert.equal(rows.rows[0].count, 25);
    assert.equal(
      (
        await restored.query(
          "SELECT actor FROM lux_workspace_members WHERE owner=$1",
          [owner],
        )
      ).rows[0].actor,
      actor,
    );
    assert.equal(
      (
        await restored.query(
          "SELECT owner FROM lux_workspace_service_accounts WHERE id=$1",
          [serviceId],
        )
      ).rows[0].owner,
      owner,
    );
    assert.equal(
      unseal(
        (
          await restored.query(
            "SELECT value FROM lux_openai_keys WHERE owner=$1",
            [owner],
          )
        ).rows[0].value,
        `${owner}:openai`,
      ),
      secret,
    );
    const highest = (
      await restored.query("SELECT max(sequence) AS value FROM lux_records")
    ).rows[0].value;
    const inserted = (
      await restored.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'project',$2,'{}') RETURNING sequence",
        [owner, randomUUID()],
      )
    ).rows[0].sequence;
    assert(BigInt(inserted) > BigInt(highest));
  } finally {
    await restored.end();
  }

  // A failed dump uploads nothing.
  const before = objects.size;
  await assert.rejects(backup(url(`lux_test_backup_missing_${suffix}`)));
  assert.equal(objects.size, before);

  // The script removes its check databases, including after a failure.
  const leftover = await control.query(
    "SELECT count(*)::int AS count FROM pg_database WHERE datname LIKE 'lux_backup_check_%'",
  );
  assert.equal(leftover.rows[0].count, 0);

  await mkdir("test-results", { recursive: true });
  await writeFile(
    "test-results/database-backup-e2e.json",
    JSON.stringify(
      {
        passed: true,
        command: "LUX_TEST_DATABASE_URL=... bun run test:backup",
        postgres: (await control.query("SHOW server_version")).rows[0]
          .server_version,
        backup: receipt,
        uploadedBytes: uploaded.length,
        restoredRows: 25,
        workspaceMembershipRestored: true,
        serviceOwnershipRestored: true,
        encryptionContextRestored: true,
        sequenceRestored: true,
        failedDumpUploaded: false,
        objectLock: lock,
        backupRoleProvisioned: true,
        backupRoleWritesDenied: true,
        checkDatabasesLeft: 0,
      },
      null,
      2,
    ) + "\n",
  );
  console.log(
    "Backup restored with all rows. Receipt: test-results/database-backup-e2e.json",
  );
} finally {
  for (const name of Object.values(names))
    await control.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await control.query(`DROP ROLE IF EXISTS ${backupRole}`);
  await control.end();
  s3.close();
  await rm(directory, { recursive: true, force: true });
}
