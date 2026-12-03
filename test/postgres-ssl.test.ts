import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

function connectionSettings(query: string) {
  const expectedPassword = `${randomUUID()}:@`;
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
        import { Client } from "pg";
        import { database, migrationDatabase } from "./src/postgres.ts";
        const warnings = [];
        process.on("warning", warning => warnings.push(warning.message));
        const pools = [database(), migrationDatabase()];
        const settings = pools.map(pool => {
          const config = new Client(pool.options).connectionParameters;
          return {
            ssl: config.ssl,
            host: config.host,
            user: config.user,
            password: config.password,
            database: config.database,
            channelBinding: new URL(pool.options.connectionString).searchParams.get("channel_binding"),
          };
        });
        await new Promise(resolve => setImmediate(resolve));
        await Promise.all(pools.map(pool => pool.end()));
        console.log(JSON.stringify({ settings, warnings }));
      `,
    ],
    {
      cwd: new URL("../", import.meta.url),
      env: {
        ...process.env,
        DATABASE_URL: `postgresql://fixture:${encodeURIComponent(expectedPassword)}@localhost/lux_test_ssl${query}`,
        LUX_RUNTIME_DATABASE_URL: "",
        LUX_MIGRATION_DATABASE_URL: "",
      },
      encoding: "utf8",
      timeout: 10000,
    },
  );
  assert.equal(result.status, 0, result.stderr);
  const parsed = JSON.parse(result.stdout) as {
    settings: {
      ssl: false | { rejectUnauthorized?: boolean };
      host: string;
      user: string;
      password: string;
      database: string;
      channelBinding: string | null;
    }[];
    warnings: string[];
  };
  return { ...parsed, expectedPassword };
}

for (const mode of ["prefer", "require", "verify-ca", "verify-full"]) {
  test(`database pools preserve verified TLS without warnings for ${mode}`, () => {
    const { settings, warnings, expectedPassword } = connectionSettings(
      `?sslmode=${mode}&channel_binding=require`,
    );
    assert.deepEqual(warnings, []);
    for (const config of settings) {
      assert.ok(config.ssl);
      assert.notEqual(config.ssl.rejectUnauthorized, false);
      assert.equal(config.host, "localhost");
      assert.equal(config.user, "fixture");
      assert.equal(config.password, expectedPassword);
      assert.equal(config.database, "lux_test_ssl");
      assert.equal(config.channelBinding, "require");
    }
  });
}

for (const query of ["", "?sslmode=disable"]) {
  test(`local database pools keep TLS disabled with ${query || "no SSL mode"}`, () => {
    const { settings, warnings } = connectionSettings(query);
    assert.deepEqual(warnings, []);
    assert.ok(settings.every((config) => config.ssl === false));
  });
}

test("database pools preserve explicitly selected libpq compatibility", () => {
  const { settings, warnings } = connectionSettings(
    "?sslmode=require&uselibpqcompat=true",
  );
  assert.deepEqual(warnings, []);
  for (const config of settings) {
    assert.ok(config.ssl);
    assert.equal(config.ssl.rejectUnauthorized, false);
  }
});
