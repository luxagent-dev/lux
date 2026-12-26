// Weekly off-Neon database backup. Dumps the database, proves the dump
// restores with every row, then uploads it to S3. Nothing is uploaded unless
// the restore check passes. Prints a JSON receipt on stdout.
//
// LUX_BACKUP_DATABASE_URL       Read access to the database. Use Neon's direct
//                               (unpooled) URL: the pooler cannot share the
//                               dump's snapshot.
// LUX_BACKUP_CHECK_SERVER_URL   A disposable PostgreSQL server for the restore
//                               check. Never point this at production.
// S3_BUCKET, AWS_REGION         Where backups go, under backups/database/.
//
// To restore: download the object, then
//   pg_restore --no-owner --no-privileges --dbname=<empty database URL> <file>
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import pg from "pg";

const run = promisify(execFile);
// S3 accepts at most 5 GiB in one upload. Stop and revisit before that.
const maximumBytes = 5 * 1024 ** 3;
// Each backup is locked in S3 for as long as the bucket keeps it (the
// DatabaseBackupExpiry rule in infra/s3.yaml), so no credential short of an
// administrator's governance bypass can delete it early.
const retainedDays = 35;

const tables = `SELECT format('%I.%I', table_schema, table_name) AS name, table_name
  FROM information_schema.tables
  WHERE table_type='BASE TABLE'
    AND table_schema NOT IN ('pg_catalog','information_schema')
  ORDER BY 1`;

async function rowCounts(client) {
  const counts = {};
  for (const table of (await client.query(tables)).rows)
    counts[table.table_name] = Number(
      (await client.query(`SELECT count(*) AS count FROM ${table.name}`))
        .rows[0].count,
    );
  return counts;
}

// Read in bounded pages from the same exported snapshot. Hash canonical JSONB
// rows in content order, including duplicates. Counts alone miss altered data.
async function contentDigests(client) {
  const digests = {};
  for (const table of (await client.query(tables)).rows) {
    const hash = createHash("sha256");
    await client.query(
      `DECLARE backup_rows NO SCROLL CURSOR FOR SELECT to_jsonb(t)::text AS value FROM ${table.name} t ORDER BY to_jsonb(t)::text COLLATE "C"`,
    );
    try {
      for (;;) {
        const page = (await client.query("FETCH 500 FROM backup_rows")).rows;
        if (!page.length) break;
        for (const { value } of page)
          hash.update(`${Buffer.byteLength(value)}:${value}\n`);
      }
    } finally {
      await client.query("CLOSE backup_rows");
    }
    digests[table.table_name] = hash.digest("hex");
  }
  return digests;
}

async function schemaVersion(client) {
  return Number(
    (await client.query("SELECT max(version) AS version FROM lux_migrations"))
      .rows[0].version,
  );
}

// Tool output can include connection details; keep only the first line.
const failure = (step, error) =>
  new Error(
    `${step} failed: ${String(error.stderr || error.message)
      .split("\n")[0]
      .replace(/postgres(ql)?:\/\/\S+/g, "<database>")}`,
  );

// Keep passwords out of command arguments, including the Podman wrapper.
export function toolConnection(connectionString, parent = process.env) {
  const url = new URL(connectionString);
  let password = decodeURIComponent(url.password);
  url.password = "";
  // Preserve libpq query escaping. URLSearchParams would turn spaces into +.
  const options = url.search
    .slice(1)
    .split("&")
    .filter((option) => {
      const [key, ...value] = option.split("=");
      if (decodeURIComponent(key) !== "password") return true;
      password = decodeURIComponent(value.join("="));
      return false;
    });
  url.search = options.join("&");
  const env = { ...parent };
  delete env.LUX_BACKUP_DATABASE_URL;
  delete env.LUX_BACKUP_CHECK_SERVER_URL;
  if (password) env.PGPASSWORD = password;
  return { argument: `--dbname=${url}`, env };
}

export async function backupDatabase(env = process.env) {
  const sourceUrl = env.LUX_BACKUP_DATABASE_URL;
  const checkServer = env.LUX_BACKUP_CHECK_SERVER_URL;
  assert(sourceUrl, "LUX_BACKUP_DATABASE_URL is required.");
  assert(checkServer, "LUX_BACKUP_CHECK_SERVER_URL is required.");
  assert(env.S3_BUCKET, "S3_BUCKET is required.");
  const startedAt = new Date();
  const directory = await mkdtemp(join(tmpdir(), "lux-backup-"));
  const file = join(directory, "database.dump");
  const checkName = `lux_backup_check_${randomUUID().replaceAll("-", "")}`;
  const checkUrl = Object.assign(new URL(checkServer), {
    pathname: `/${checkName}`,
  }).toString();
  const source = new pg.Client({ connectionString: sourceUrl });
  const control = new pg.Client({ connectionString: checkServer });
  let created = false;
  try {
    await source.connect();
    // Count and dump from one snapshot, so the restore must match exactly.
    await source.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await source.query("SET LOCAL TIME ZONE 'UTC'");
    const snapshot = (await source.query("SELECT pg_export_snapshot() AS id"))
      .rows[0].id;
    const expected = await rowCounts(source);
    const contentSha256 = await contentDigests(source);
    const version = await schemaVersion(source);
    const dump = toolConnection(sourceUrl);
    await run(
      "pg_dump",
      [
        "--format=custom",
        "--no-password",
        "--no-owner",
        "--no-privileges",
        `--snapshot=${snapshot}`,
        `--file=${file}`,
        dump.argument,
      ],
      { maxBuffer: 1024 ** 2, env: dump.env },
    ).catch((error) => {
      throw failure("pg_dump", error);
    });
    await source.query("COMMIT");
    const { size } = await stat(file);
    assert(size <= maximumBytes, "The backup is larger than one S3 upload.");

    await control.connect();
    await control.query(`CREATE DATABASE ${checkName}`);
    created = true;
    const restore = toolConnection(checkUrl);
    await run(
      "pg_restore",
      [
        "--exit-on-error",
        "--no-password",
        "--no-owner",
        "--no-privileges",
        restore.argument,
        file,
      ],
      { maxBuffer: 1024 ** 2, env: restore.env },
    ).catch((error) => {
      throw failure("pg_restore", error);
    });
    const restored = new pg.Client({ connectionString: checkUrl });
    await restored.connect();
    try {
      await restored.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      await restored.query("SET LOCAL TIME ZONE 'UTC'");
      assert.deepEqual(
        await rowCounts(restored),
        expected,
        "The restored copy does not have the same rows.",
      );
      assert.equal(await schemaVersion(restored), version);
      assert.deepEqual(
        await contentDigests(restored),
        contentSha256,
        "Restored row contents changed.",
      );
      await restored.query("COMMIT");
    } finally {
      await restored.end();
    }

    const hash = createHash("sha256");
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    const digest = hash.digest();
    const sha256 = digest.toString("hex");
    const key = `backups/database/${startedAt
      .toISOString()
      .replaceAll(":", "-")
      .replace(/\.\d+Z$/, "Z")}.dump`;
    const retainUntil = new Date(
      startedAt.getTime() + retainedDays * 24 * 60 * 60 * 1000,
    );
    const s3 = new S3Client({
      region: env.AWS_REGION,
      forcePathStyle: !!env.AWS_ENDPOINT_URL_S3,
      maxAttempts: 3,
      // Send the file as-is with our own SHA-256; S3 rejects a mismatch.
      requestChecksumCalculation: "WHEN_REQUIRED",
    });
    try {
      await s3.send(
        new PutObjectCommand({
          Bucket: env.S3_BUCKET,
          Key: key,
          Body: createReadStream(file),
          ContentLength: size,
          ContentType: "application/octet-stream",
          ServerSideEncryption: "AES256",
          Metadata: { sha256, "schema-version": String(version) },
          ChecksumSHA256: digest.toString("base64"),
          // S3 requires the algorithm header for uploads with a retention date.
          ChecksumAlgorithm: "SHA256",
          ObjectLockMode: "GOVERNANCE",
          ObjectLockRetainUntilDate: retainUntil,
          IfNoneMatch: "*",
        }),
      );
    } finally {
      s3.destroy();
    }
    return {
      passed: true,
      key,
      bytes: size,
      sha256,
      schemaVersion: version,
      retainUntil: retainUntil.toISOString(),
      tables: expected,
      contentSha256,
      verification: "schema, row counts and canonical row contents",
      startedAt: startedAt.toISOString(),
      completedAt: new Date().toISOString(),
    };
  } finally {
    await source.end().catch(() => {});
    if (created)
      await control.query(`DROP DATABASE IF EXISTS ${checkName} WITH (FORCE)`);
    await control.end().catch(() => {});
    await rm(directory, { recursive: true, force: true });
  }
}

if (import.meta.url === `file://${process.argv[1]}`)
  console.log(JSON.stringify(await backupDatabase(), null, 2));
