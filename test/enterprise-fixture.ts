import "./clerk-accounts.ts";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { database } from "../src/postgres.ts";
import { hostedAPI, csrf, failure } from "../src/hosted-api.ts";
import { sessionRequest, customerRequest } from "../src/customer-requests.ts";
import type { CustomerAccess } from "../src/customer-access.ts";
import { localStorage } from "./enterprise-storage.ts";

export async function enterpriseFixture(name: string) {
  const input = process.env.LUX_TEST_DATABASE_URL || process.env.DATABASE_URL;
  assert(
    input && /^\/lux_test_[a-z0-9_]+$/.test(new URL(input).pathname),
    "Use a disposable test database.",
  );
  const admin = new Pool({ connectionString: input });
  const databaseName = `lux_test_enterprise_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`CREATE DATABASE ${databaseName}`);
  const url = new URL(input);
  url.pathname = `/${databaseName}`;
  const pool = new Pool({ connectionString: url.toString() });
  Object.assign(process.env, {
    DATABASE_URL: url.toString(),
    APP_ORIGIN: "http://localhost:3100",
    LUX_CSRF_SECRET: randomBytes(32).toString("hex"),
    LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
    CRON_SECRET: "offline-fixture",
  });
  const storage = await localStorage();
  await migrate(pool);
  const receipts: unknown[] = [];
  const call = async (
    user: string,
    path: string,
    method = "GET",
    body?: unknown,
    workspace?: string,
    access?: CustomerAccess,
    headers: Record<string, string> = {},
    sessionId?: string,
  ) => {
    const actor = `clerk:${user}`;
    const request = new Request(
      `${process.env.APP_ORIGIN}/api${access ? "/v1" : ""}${path}`,
      {
        method,
        headers: {
          origin: process.env.APP_ORIGIN!,
          "content-type": "application/json",
          "x-lux-csrf": csrf(workspace || actor),
          ...(["POST", "PATCH"].includes(method)
            ? { "idempotency-key": randomUUID() }
            : {}),
          ...(workspace ? { "x-lux-workspace": workspace } : {}),
          ...headers,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
    );
    let response: Response;
    try {
      response = access
        ? await customerRequest(request, access, (buffered, store) =>
            hostedAPI(buffered, actor, access, store),
          )
        : await sessionRequest(
            request,
            actor,
            (buffered, store) =>
              hostedAPI(buffered, actor, undefined, store, {
                userId: user,
                email: `${user}@example.test`,
              }),
            sessionId,
          );
    } catch (error) {
      response = failure(error);
    }
    const text = await response.text();
    let data: any;
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
    receipts.push({ user, path, method, workspace, status: response.status });
    return { status: response.status, data, response };
  };
  const close = async () => {
    await mkdir("test-results/enterprise", { recursive: true });
    await writeFile(
      `test-results/enterprise/${name}.json`,
      JSON.stringify(
        {
          command: `DATABASE_URL=<disposable PostgreSQL> node test/enterprise-${name}.ts`,
          receipts,
        },
        null,
        2,
      ),
    );
    await database().end();
    await pool.end();
    await admin.query(`DROP DATABASE ${databaseName}`);
    await admin.end();
    storage.close();
  };
  return { pool, call, receipts, close };
}
