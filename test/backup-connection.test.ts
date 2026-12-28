import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { toolConnection } from "../scripts/backup-database.mjs";

const parent = {
  NODE_ENV: "test" as const,
  LUX_BACKUP_DATABASE_URL: "source",
  LUX_BACKUP_CHECK_SERVER_URL: "target",
  PGPASSWORD: randomUUID(),
  RUNNER_TEMP: "/tmp",
};

test("backup tools receive only their own database password", () => {
  const password = randomUUID() + "@%";
  assert.deepEqual(
    toolConnection(
      `postgres://user:${encodeURIComponent(password)}@db/app?sslmode=require`,
      parent,
    ),
    {
      argument: "--dbname=postgres://user@db/app?sslmode=require",
      env: { NODE_ENV: "test", RUNNER_TEMP: "/tmp", PGPASSWORD: password },
    },
  );
  assert.deepEqual(
    toolConnection("postgres://backup@localhost/check", parent),
    {
      argument: "--dbname=postgres://backup@localhost/check",
      env: {
        NODE_ENV: "test",
        RUNNER_TEMP: "/tmp",
        PGPASSWORD: parent.PGPASSWORD,
      },
    },
  );
});

test("the last password option wins and other options keep their escaping", () => {
  const value = randomUUID();
  assert.deepEqual(
    toolConnection(
      `postgresql://user:${randomUUID()}@db/app?password=${randomUUID()}&application_name=a%20b&%70assword=${value}+b%3Dc`,
      parent,
    ),
    {
      argument: "--dbname=postgresql://user@db/app?application_name=a%20b",
      env: {
        NODE_ENV: "test",
        RUNNER_TEMP: "/tmp",
        PGPASSWORD: value + "+b=c",
      },
    },
  );
});

test("the backup wrapper forwards the variable by name", () => {
  const workflow = readFileSync(
    ".github/workflows/database-backup.yml",
    "utf8",
  );
  assert.match(workflow, /exec podman run .* -e PGPASSWORD /);
});
