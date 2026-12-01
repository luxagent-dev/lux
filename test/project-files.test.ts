// Failures: cross-account/project reads, altered ciphertext, path traversal,
// oversized or ambiguous base64, duplicate uploads, stale selections, deletion
// during a live session, and plaintext in run snapshots or metadata responses.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { PostgresStore, database } from "../src/postgres.ts";
import { projectSchema, agentSchema } from "../src/domain.ts";
import { hostedAPI } from "../src/hosted-api.ts";
import {
  resolveInputFiles,
  uploadSchema,
  reencryptFiles,
} from "../src/project-files.ts";

test("file uploads reject paths and noncanonical or oversized content", () => {
  const good = {
    fileId: randomUUID(),
    name: "customers.csv",
    contentBase64: "",
  };
  assert.equal(uploadSchema.parse(good).contentBase64, "");
  for (const name of ["../a", "/a", "a/b", "a\\b", ".", "..", "a\n.csv"])
    assert.throws(() => uploadSchema.parse({ ...good, name }));
  for (const contentBase64 of [
    "YQ",
    "YQ==\n",
    "!!!!",
    Buffer.alloc(1048577).toString("base64"),
  ])
    assert.throws(() => uploadSchema.parse({ ...good, contentBase64 }));
  assert.throws(() =>
    agentSchema.parse({
      name: "Files",
      projectId: randomUUID(),
      inputFiles: Array.from({ length: 5 }, () => randomUUID()),
    }),
  );
});

test(
  "project files round-trip binary bytes through the authenticated API",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const source = new URL(process.env.LUX_TEST_DATABASE_URL!);
    assert.match(source.pathname, /^\/lux_test_[a-z0-9_]+$/);
    const schema = `files_${randomUUID().replaceAll("-", "")}`;
    const admin = new Pool({ connectionString: source.toString() });
    await admin.query(`CREATE SCHEMA ${schema}`);
    source.searchParams.set("options", `-c search_path=${schema}`);
    process.env.DATABASE_URL = source.toString();
    const pool = database();
    process.env.LUX_ENCRYPTION_KEY = randomBytes(32).toString("base64");
    const store = new PostgresStore(`files-${randomUUID()}`, pool);
    const other = new PostgresStore(`other-${randomUUID()}`, pool);
    const call = (
      method: string,
      path: string,
      body?: unknown,
      owner = store.owner,
      scopes = ["read", "write", "cleanup"],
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
      await migrate(pool);
      const project = await store.insert(
        "project",
        projectSchema.parse({ origin: "https://example.test" }),
      );
      const another = await store.insert(
        "project",
        projectSchema.parse({ origin: "https://other.test" }),
      );
      const fileId = randomUUID(),
        name = "customers.csv";
      const bytes = Buffer.concat([
        Buffer.from("name\nAlice\nBob\n"),
        Buffer.from(Array.from({ length: 256 }, (_, i) => i)),
      ]);
      const upload = { fileId, name, contentBase64: bytes.toString("base64") };
      const url = `/projects/${project.id}/files`;
      await assert.rejects(
        () => call("PUT", url, upload, other.owner),
        /not found/,
      );
      await assert.rejects(
        () => call("PUT", url, upload, store.owner, ["read"]),
        /permit/,
      );
      const saved = await call("PUT", url, upload);
      assert.equal(saved.status, 200, await saved.clone().text());
      const metadata = await saved.json();
      assert.equal(metadata.id, fileId);
      assert.equal(metadata.size, bytes.length);
      assert(!JSON.stringify(metadata).includes(upload.contentBase64));
      assert.equal((await call("PUT", url, upload)).status, 200);
      await assert.rejects(
        () => call("PUT", url, { ...upload, name: "changed.csv" }),
        /different upload/,
      );
      await assert.rejects(
        () => call("GET", `/files/${fileId}`, undefined, other.owner),
        /not found/,
      );
      const downloaded = await (await call("GET", `/files/${fileId}`)).json();
      assert.deepEqual(Buffer.from(downloaded.contentBase64, "base64"), bytes);
      const selected = await resolveInputFiles(store, project.id, [fileId]);
      assert.equal(selected[0]!.path, `/workspace/inputs/${fileId}/${name}`);
      assert.deepEqual(Buffer.from(selected[0]!.data, "base64"), bytes);
      // Batch failures: order changes, a missing/foreign file is accepted, or
      // loading each selected file repeats the same project lookup.
      const secondId = randomUUID();
      await call("PUT", url, {
        fileId: secondId,
        name: "second.txt",
        contentBase64: Buffer.from("second").toString("base64"),
      });
      let selectionReads = 0;
      const query = store.query.bind(store);
      const tracking = t.mock.method(
        store,
        "query",
        (sql: string, values: unknown[] = []) => {
          if (/^SELECT/i.test(sql.trim())) selectionReads++;
          return query(sql, values);
        },
      );
      try {
        const ordered = await resolveInputFiles(store, project.id, [
          secondId,
          fileId,
        ]);
        assert.deepEqual(
          ordered.map((file) => file.path),
          [
            `/workspace/inputs/${secondId}/second.txt`,
            `/workspace/inputs/${fileId}/${name}`,
          ],
        );
        assert.equal(selectionReads, 2);
        await assert.rejects(() =>
          resolveInputFiles(store, project.id, [fileId, randomUUID()]),
        );
      } finally {
        tracking.mock.restore();
      }
      await call("DELETE", url, { fileId: secondId });
      await assert.rejects(() =>
        resolveInputFiles(store, another.id, [fileId]),
      );
      await assert.rejects(() =>
        resolveInputFiles(other, project.id, [fileId]),
      );
      const row = (
        await store.query(
          "SELECT value FROM lux_files WHERE owner=$1 AND id=$2",
          [store.owner, fileId],
        )
      ).rows[0]!;
      assert(!row.value.includes(upload.contentBase64));
      await store.query(
        "UPDATE lux_files SET value=$3 WHERE owner=$1 AND id=$2",
        [store.owner, fileId, row.value.slice(0, -8) + "AAAAAAAA"],
      );
      await assert.rejects(() =>
        resolveInputFiles(store, project.id, [fileId]),
      );
      await store.query(
        "UPDATE lux_files SET value=$3 WHERE owner=$1 AND id=$2",
        [store.owner, fileId, row.value],
      );
      const agent = await store.insert(
        "agent",
        agentSchema.parse({
          name: "Files",
          projectId: project.id,
          inputFiles: [fileId],
        }),
      );
      assert(!JSON.stringify(agent).includes(upload.contentBase64));
      const run = await store.insert("run", {
        agentId: agent.id,
        state: "running",
        snapshot: { project, agent },
      } as any);
      await assert.rejects(
        () => call("DELETE", url, { fileId }),
        /Stop project runs/,
      );
      await store.update("run", run.id, {
        state: "stopped",
        completedAt: new Date().toISOString(),
      });
      assert.equal((await call("DELETE", url, { fileId })).status, 200);
      await assert.rejects(() => call("GET", `/files/${fileId}`), /not found/);
      await assert.rejects(() =>
        resolveInputFiles(store, project.id, [fileId]),
      );
      const large = {
        fileId: randomUUID(),
        name: "binary.bin",
        contentBase64: Buffer.alloc(1048576, 7).toString("base64"),
      };
      assert.equal((await call("PUT", url, large)).status, 200);
      assert.deepEqual(
        (await (await call("GET", url)).json()).map((file: any) => file.id),
        [large.fileId],
      );
      const previousKey = process.env.LUX_ENCRYPTION_KEY;
      process.env.LUX_ENCRYPTION_KEY = randomBytes(32).toString("base64");
      process.env.LUX_ENCRYPTION_PREVIOUS_KEYS = JSON.stringify([previousKey]);
      assert.equal((await reencryptFiles(store)).rotated, 1);
      delete process.env.LUX_ENCRYPTION_PREVIOUS_KEYS;
      assert.deepEqual(
        Buffer.from(
          (await (await call("GET", `/files/${large.fileId}`)).json())
            .contentBase64,
          "base64",
        ),
        Buffer.alloc(1048576, 7),
      );
      for (let index = 0; index < 9; index++)
        await call("PUT", url, {
          fileId: randomUUID(),
          name: `empty-${index}.txt`,
          contentBase64: "",
        });
      await assert.rejects(
        () =>
          call("PUT", url, {
            fileId: randomUUID(),
            name: "eleventh.txt",
            contentBase64: "",
          }),
        /10 per project/,
      );
      for (let index = 0; index < 10; index++)
        await call("PUT", `/projects/${another.id}/files`, {
          fileId: randomUUID(),
          name: `empty-${index}.txt`,
          contentBase64: "",
        });
      const third = await store.insert(
        "project",
        projectSchema.parse({ origin: "https://third.test" }),
      );
      await assert.rejects(
        () =>
          call("PUT", `/projects/${third.id}/files`, {
            fileId: randomUUID(),
            name: "twenty-first.txt",
            contentBase64: "",
          }),
        /20 per account/,
      );
      await mkdir("test-results/project-files", { recursive: true });
      await writeFile(
        "test-results/project-files/api.json",
        JSON.stringify(
          {
            passed: true,
            binaryBytes: bytes.length,
            maxFileBytes: 1048576,
            ownershipDenied: true,
            replaySafe: true,
            activeDeletionDenied: true,
          },
          null,
          2,
        ),
      );
    } finally {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  },
);
