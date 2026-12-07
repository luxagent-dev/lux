import { seal, unseal } from "../src/secrets.ts";
// Failure cases: wrong key/account/project, altered ciphertext, key rotation,
// secret-bearing reads, invalid hosts, excessive credentials, and mutation
// racing with a run. The API check uses disposable PostgreSQL, not production.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import {
  sealApiCredential,
  openApiCredential,
  apiCredentialSchema,
  isPublicApiHost,
  reencryptApiCredentials,
} from "../src/api-credentials.ts";
import { projectSchema } from "../src/domain.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { migrate } from "../scripts/migrate.ts";
import { hostedAPI } from "../src/hosted-api.ts";

test("API credential encryption binds identity and supports key rotation", () => {
  const previous = process.env.LUX_ENCRYPTION_KEY;
  const ring = process.env.LUX_ENCRYPTION_PREVIOUS_KEYS;
  try {
    const old = randomBytes(32).toString("base64");
    process.env.LUX_ENCRYPTION_KEY = old;
    const legacy = seal("legacy-saved-login", "legacy-context");
    const boxed = sealApiCredential("secret-token", "account:project:GitHub");
    assert(!boxed.includes("secret-token"));
    assert.equal(
      openApiCredential(boxed, "account:project:GitHub"),
      "secret-token",
    );
    assert.throws(() => openApiCredential(boxed, "another:project:GitHub"));
    assert.throws(() =>
      openApiCredential(boxed.slice(0, -4) + "AAAA", "account:project:GitHub"),
    );
    process.env.LUX_ENCRYPTION_KEY = randomBytes(32).toString("base64");
    assert.throws(() => openApiCredential(boxed, "account:project:GitHub"));
    process.env.LUX_ENCRYPTION_PREVIOUS_KEYS = JSON.stringify([old]);
    assert.equal(
      openApiCredential(boxed, "account:project:GitHub"),
      "secret-token",
    );
    assert.equal(unseal(legacy, "legacy-context"), "legacy-saved-login");
    const replaced = sealApiCredential(
      openApiCredential(boxed, "account:project:GitHub"),
      "account:project:GitHub",
    );
    delete process.env.LUX_ENCRYPTION_PREVIOUS_KEYS;
    assert.equal(
      openApiCredential(replaced, "account:project:GitHub"),
      "secret-token",
    );
  } finally {
    if (previous === undefined) delete process.env.LUX_ENCRYPTION_KEY;
    else process.env.LUX_ENCRYPTION_KEY = previous;
    if (ring === undefined) delete process.env.LUX_ENCRYPTION_PREVIOUS_KEYS;
    else process.env.LUX_ENCRYPTION_PREVIOUS_KEYS = ring;
  }
});

test("API credentials accept exact hosts; only public ones work everywhere", () => {
  const input = {
    name: "GitHub test repo",
    value: "token",
    hosts: ["api.github.com"],
  };
  assert.deepEqual(apiCredentialSchema.parse(input), input);
  for (const host of [
    "*",
    "*.github.com",
    "https://api.github.com",
    "api.github.com/path",
    "api.github.com:443",
    "127.1",
  ])
    assert.throws(() => apiCredentialSchema.parse({ ...input, hosts: [host] }));
  // Local names and addresses are exact hosts, but only projects with local
  // network access may save them.
  for (const host of [
    "localhost",
    "127.0.0.1",
    "169.254.169.254",
    "app.local",
  ]) {
    assert.deepEqual(
      apiCredentialSchema.parse({ ...input, hosts: [host] }).hosts,
      [host],
    );
    assert.equal(isPublicApiHost(host), false);
  }
  assert.equal(isPublicApiHost("api.github.com"), true);
  assert.throws(() =>
    apiCredentialSchema.parse({ ...input, value: "token\nheader" }),
  );
});

test(
  "API token save/list/select/delete is private and account scoped",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async () => {
    process.env.DATABASE_URL = process.env.LUX_TEST_DATABASE_URL;
    assert.match(
      new URL(process.env.DATABASE_URL!).pathname,
      /^\/lux_test_[a-z0-9_]+$/,
    );
    process.env.LUX_ENCRYPTION_KEY = randomBytes(32).toString("base64");
    const pool = database();
    await migrate(pool);
    const store = new PostgresStore(`api-credentials-${randomUUID()}`);
    const stranger = new PostgresStore(`api-stranger-${randomUUID()}`);
    const call = async (
      method: string,
      path: string,
      body?: unknown,
      owner = store.owner,
      scopes = ["read", "write", "credentials"],
    ) =>
      hostedAPI(
        new Request(`https://lux.test/api/v1${path}`, {
          method,
          headers: { "content-type": "application/json" },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
        owner,
        { id: "test", owner, scopes },
      );
    try {
      const project = await store.insert(
        "project",
        projectSchema.parse({ origin: "https://example.test" }),
      );
      const path = `/projects/${project.id}/api-tokens`;
      const input = {
        name: "GitHub test repo",
        value: `not-a-real-token-${randomUUID()}`,
        hosts: ["api.github.com"],
      };
      await assert.rejects(
        () => call("PUT", path, input, store.owner, ["write"]),
        /permission|scope|permit/,
      );
      await assert.rejects(
        () => call("PUT", path, input, stranger.owner),
        /not found/,
      );
      const saved = await (await call("PUT", path, input)).json();
      assert.equal(saved.name, input.name);
      assert(!JSON.stringify(saved).includes(input.value));
      const listed = await (await call("GET", path)).json();
      assert.equal(listed.length, 1);
      assert.deepEqual(listed[0].hosts, input.hosts);
      assert(!JSON.stringify(listed).includes(input.value));
      const row = (
        await store.query(
          "SELECT value FROM lux_secrets WHERE owner=$1 AND project_id=$2 AND name=$3",
          [store.owner, project.id, `api:${input.name}`],
        )
      ).rows[0];
      assert(row && !row.value.includes(input.value));
      const context = `${store.owner}:${project.id}:api:${input.name}`;
      assert.equal(
        JSON.parse(openApiCredential(row.value, context)).value,
        input.value,
      );
      const activeId = randomUUID();
      await store.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'run',$2,$3)",
        [
          store.owner,
          activeId,
          {
            id: activeId,
            state: "queued",
            snapshot: { project: { id: project.id } },
          },
        ],
      );
      await assert.rejects(
        () => call("PUT", path, { ...input, value: "must-not-replace" }),
        /Stop project runs/,
      );
      await assert.rejects(
        () => call("DELETE", path, { name: input.name }),
        /Stop project runs/,
      );
      await store.query("DELETE FROM lux_records WHERE owner=$1 AND id=$2", [
        store.owner,
        activeId,
      ]);
      const oldKey = process.env.LUX_ENCRYPTION_KEY;
      process.env.LUX_ENCRYPTION_PREVIOUS_KEYS = JSON.stringify([oldKey]);
      process.env.LUX_ENCRYPTION_KEY = randomBytes(32).toString("base64");
      assert.equal((await reencryptApiCredentials(store)).rotated, 1);
      delete process.env.LUX_ENCRYPTION_PREVIOUS_KEYS;
      assert.equal(
        (await (await call("GET", path)).json())[0].name,
        input.name,
      );
      const updated = await (
        await call("PUT", path, { ...input, value: "replacement" })
      ).json();
      assert.equal(updated.name, input.name);
      const removed = await (
        await call("DELETE", path, { name: input.name })
      ).json();
      assert.equal(removed.configured, false);
      assert.deepEqual(await (await call("GET", path)).json(), []);
      await mkdir("test-results/api-credentials", { recursive: true });
      await writeFile(
        "test-results/api-credentials/storage.json",
        JSON.stringify(
          {
            passed: true,
            steps: [
              "save",
              "list metadata",
              "deny other owner",
              "deny write-only token",
              "replace",
              "delete",
            ],
            encryption: "AES-256-GCM",
            secretReturned: false,
          },
          null,
          2,
        ),
      );
    } finally {
      await store.query("DELETE FROM lux_secrets WHERE owner=ANY($1)", [
        [store.owner, stranger.owner],
      ]);
      await store.query("DELETE FROM lux_records WHERE owner=ANY($1)", [
        [store.owner, stranger.owner],
      ]);
      await pool.end();
    }
  },
);
