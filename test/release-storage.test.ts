// Failures: missing list permission passes promotion; corrupt reads, partial
// deletes or a lost write response leave a passing receipt or unbounded objects;
// SDK retries multiply requests; unauthorized callers reach storage.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, writeFile } from "node:fs/promises";
import { releaseMigration } from "../src/release-migrations.ts";
import { checkEvidenceStorage } from "../src/evidence-storage-check.ts";

test("release promotion requires the staged identity's bounded evidence lifecycle", async () => {
  const objects = new Map<string, Buffer>();
  let fault = "",
    requests = 0,
    migrations = 0;
  const server = createServer(async (req, res) => {
    requests++;
    const url = new URL(req.url!, "http://fixture");
    const key = url.pathname.slice("/release-test/".length);
    if (req.method === "PUT") {
      assert.equal(req.headers["if-none-match"], "*");
      if (objects.has(key)) return res.writeHead(412).end();
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      objects.set(key, Buffer.concat(chunks));
      assert.equal(objects.size, 1, "Only the reserved probe object may exist");
      if (fault === "lost-write") return req.socket.destroy();
      return res.writeHead(200).end();
    }
    if (req.method === "GET" && url.searchParams.has("list-type")) {
      if (fault === "denied-list")
        return res
          .writeHead(403, { "Content-Type": "application/xml" })
          .end("<Error><Code>AccessDenied</Code></Error>");
      assert.equal(url.searchParams.get("max-keys"), "1");
      const keys = [...objects.keys()].filter((k) =>
        k.startsWith(url.searchParams.get("prefix")!),
      );
      return res
        .writeHead(200, { "Content-Type": "application/xml" })
        .end(
          `<ListBucketResult><IsTruncated>false</IsTruncated>${keys.map((k) => `<Contents><Key>${k}</Key></Contents>`).join("")}</ListBucketResult>`,
        );
    }
    if (req.method === "GET") {
      const body =
        fault === "corrupt-read" ? Buffer.from("corrupt") : objects.get(key);
      if (!body) return res.writeHead(404).end();
      return res.writeHead(200, { "Content-Length": body.length }).end(body);
    }
    if (req.method === "POST" && url.searchParams.has("delete")) {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const keys = [
        ...Buffer.concat(chunks)
          .toString()
          .matchAll(/<Key>([^<]+)<\/Key>/g),
      ].map((m) => m[1]!);
      assert.equal(keys.length, 1);
      if (fault !== "partial-delete") keys.forEach((k) => objects.delete(k));
      return res
        .writeHead(200, { "Content-Type": "application/xml" })
        .end(
          `<DeleteResult>${keys.map((k) => (fault === "partial-delete" ? `<Error><Key>${k}</Key><Code>AccessDenied</Code></Error>` : `<Deleted><Key>${k}</Key></Deleted>`)).join("")}</DeleteResult>`,
        );
    }
    res.writeHead(405).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  Object.assign(process.env, {
    AWS_ENDPOINT_URL_S3: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    AWS_REGION: "us-east-1",
    S3_BUCKET: "release-test",
    AWS_ACCESS_KEY_ID: "fixture",
    AWS_SECRET_ACCESS_KEY: "fixture",
  });
  const sha = "a".repeat(40);
  const request = () =>
    new Request("https://staged.vercel.app/api/release/migrate", {
      method: "POST",
      headers: { authorization: "Bearer fixture" },
      body: JSON.stringify({ sha }),
    });
  const dependencies = {
    verify: async () => ({ run_id: "123", run_attempt: "1" }),
    apply: async () => {
      migrations++;
      return { applied: [] };
    },
    checkStorage: checkEvidenceStorage,
    saveLines: async () => {},
  };
  const results = [];
  try {
    const denied = await releaseMigration(request(), sha, {
      ...dependencies,
      verify: async () => {
        throw Error("unauthorized");
      },
    });
    assert.equal(denied.status, 401);
    assert.equal(requests, 0);
    for (fault of [
      "",
      "denied-list",
      "corrupt-read",
      "lost-write",
      "partial-delete",
      "stale-object",
      "",
    ]) {
      requests = 0;
      const previousMigrations = migrations;
      const response = await releaseMigration(request(), sha, dependencies);
      assert.equal(response.status, fault ? 503 : 200);
      assert.equal(migrations - previousMigrations, fault ? 0 : 1);
      assert(requests <= 6, `Request bound exceeded for ${fault}: ${requests}`);
      assert.equal(objects.size, fault === "partial-delete" ? 1 : 0);
      const receipt = await response.json();
      if (!fault) {
        assert.equal(receipt.storage.passed, true);
        assert.equal(requests, 5);
      }
      results.push({
        fault: fault || "none",
        status: response.status,
        requests,
        remainingObjects: objects.size,
      });
    }
    await mkdir("test-results/release", { recursive: true });
    await writeFile(
      "test-results/release/storage-gate.json",
      JSON.stringify(
        { command: "node --test test/release-storage.test.ts", results },
        null,
        2,
      ),
    );
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
