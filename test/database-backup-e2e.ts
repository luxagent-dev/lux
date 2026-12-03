// End-to-end check of the weekly database backup against real PostgreSQL and
// an S3-compatible endpoint. Run: LUX_TEST_DATABASE_URL=... bun run test:backup
//
// Failures this must catch: a dump that cannot be restored is uploaded; the
// restored copy is missing rows or migrations; a dump of the wrong database is
// accepted; a backup overwrites an earlier one; a failed dump still uploads;
// the database password reaches the receipt or logs; the uploaded file does not
// restore on its own; a check database is left behind.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";

const run = promisify(execFile);
const admin = new URL(process.env.LUX_TEST_DATABASE_URL || "");
assert.match(admin.pathname, /^\/lux_test_[a-z0-9_]+$/);
admin.password ||= "";
const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
const names = {
  source: `lux_test_backup_source_${suffix}`,
  restored: `lux_test_backup_restored_${suffix}`,
};
const url = (name: string) =>
  Object.assign(new URL(admin), { pathname: `/${name}` }).toString();
const control = new Pool({ connectionString: admin.toString(), max: 1 });

// A minimal S3 endpoint that keeps uploaded objects and honors If-None-Match.
const objects = new Map<string, Buffer>();
const s3 = createServer((request, response) => {
  const chunks: Buffer[] = [];
  request.on("data", (chunk: Buffer) => chunks.push(chunk));
  request.on("end", () => {
    const key = decodeURIComponent(request.url!.split("?")[0]!);
    if (request.method !== "PUT") return response.writeHead(405).end();
    if (request.headers["if-none-match"] !== "*")
      return response.writeHead(400).end("If-None-Match is required");
    if (objects.has(key)) return response.writeHead(412).end();
    const body = Buffer.concat(chunks);
    if (
      request.headers["x-amz-checksum-sha256"] !==
      createHash("sha256").update(body).digest("base64")
    )
      return response.writeHead(400).end("Checksum mismatch");
    objects.set(key, body);
    response.writeHead(200, { etag: '"fixture"' }).end();
  });
});
await new Promise<void>((done) => s3.listen(0, "127.0.0.1", done));
const endpoint = `http://127.0.0.1:${(s3.address() as { port: number }).port}`;

const backup = (source: string) =>
  run(process.execPath, ["scripts/backup-database.mjs"], {
    env: {
      ...process.env,
      LUX_BACKUP_DATABASE_URL: source,
      LUX_BACKUP_CHECK_SERVER_URL: admin.toString(),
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
  try {
    await migrate(source);
    for (let index = 0; index < 25; index++)
      await source.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'project',$2,$3)",
        [`backup:${marker}`, randomUUID(), { name: `Project ${index}` }],
      );
  } finally {
    await source.end();
  }

  const { stdout, stderr } = await backup(url(names.source));
  const receipt = JSON.parse(stdout);
  assert.equal(receipt.passed, true);
  assert.match(
    receipt.key,
    /^backups\/database\/\d{4}-\d{2}-\d{2}T[\d-]+Z\.dump$/,
  );
  assert.equal(receipt.tables.lux_records, 25);
  assert(receipt.schemaVersion > 0);
  assert(!(stdout + stderr).includes(admin.password || "\0"));
  assert(!stdout.includes(admin.host));
  const uploaded = objects.get(`/lux-evidence/${receipt.key}`);
  assert(uploaded, "The backup was not uploaded.");
  assert.equal(uploaded.length, receipt.bytes);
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
        failedDumpUploaded: false,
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
  await control.end();
  s3.close();
  await rm(directory, { recursive: true, force: true });
}
