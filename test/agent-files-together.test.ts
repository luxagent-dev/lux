// Failures: a finished run's files go to storage one after another; they are
// saved out of order; a failed download or upload loses the files before it,
// saves a file twice on the retry, or leaves an unused object; more than five
// files are held at once.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { retainNativeArtifacts } from "../src/native-artifacts.ts";
import type { AgentsAPI } from "../src/provider.ts";
import { pageFixture } from "./page-fixture.ts";
import { workTogether } from "./work-together.ts";

test("a finished run's files are stored together", async (t) => {
  const uploads = workTogether();
  let puts = 0,
    refuse = -1;
  const objects = new Set<string>();
  const storage = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const key = request.url!.split("?")[0]!;
    if (request.method === "PUT") {
      const number = puts++;
      await uploads.work();
      if (number === refuse) return response.writeHead(403).end();
      objects.add(key.slice("/lux-test/".length));
      return response.writeHead(200, { ETag: '"fixture"' }).end();
    }
    const keys = [...body.matchAll(/<Key>([^<]*)<\/Key>/g)].map(
      (match) => match[1]!,
    );
    for (const item of keys) objects.delete(item);
    response
      .writeHead(200, { "content-type": "application/xml" })
      .end(
        `<DeleteResult>${keys.map((item) => `<Deleted><Key>${item}</Key></Deleted>`).join("")}</DeleteResult>`,
      );
  });
  await new Promise<void>((done) => storage.listen(0, "127.0.0.1", done));
  Object.assign(process.env, {
    AWS_ENDPOINT_URL_S3: `http://127.0.0.1:${(storage.address() as { port: number }).port}`,
    AWS_REGION: "us-east-1",
    AWS_ACCESS_KEY_ID: "local-test",
    AWS_SECRET_ACCESS_KEY: "local-test",
    S3_BUCKET: "lux-test",
  });
  const f = await pageFixture();
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "error", () => {});
  const names = Array.from({ length: 7 }, (_, n) => `shot-${n}.png`);
  let broken = "";
  const api = {
    listArtifacts: async () => ({
      has_more: false,
      data: names.map((name) => ({
        id: `file-${name}`,
        path: `/workspace/outputs/${name}`,
        session_id: "s",
        turn_id: "t",
        size_bytes: 8,
      })),
    }),
    artifactFile: async (_session: string, _turn: string, path: string) => {
      if (broken && path.endsWith(broken)) throw new Error("No download.");
      return Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    },
  } as unknown as AgentsAPI;
  const start = async () => {
    const run = await f.save("run", {
      state: "running",
      phase: "explore",
      sessionId: "s",
      verifierSessionIds: [],
      snapshot: { project: { origin: "https://example.test" }, agent: {} },
    });
    return {
      run,
      save: async () =>
        retainNativeArtifacts(
          f.store,
          await f.store.get("run", run),
          api,
          "t",
          [],
          false,
        ),
      saved: async () =>
        (
          await f.pool.query(
            "SELECT data#>>'{action,path}' AS path,data#>>'{observation,blob,key}' AS key FROM lux_records WHERE owner=$1 AND kind='evidence' AND data->>'runId'=$2 ORDER BY sequence",
            [f.workspace, run],
          )
        ).rows.map((row) => row.path.split("/").at(-1) as string),
    };
  };
  try {
    const first = await start();
    uploads.expect(5);
    await first.save();
    assert.deepEqual(await first.saved(), names);
    assert.equal(objects.size, 7);
    assert.equal(uploads.most, 5);
    await first.save();
    assert.equal(puts, 7);

    // A failed download keeps the files before it. The retry saves the rest.
    const second = await start();
    broken = "shot-3.png";
    await assert.rejects(second.save(), /No download/);
    assert.deepEqual(await second.saved(), names.slice(0, 3));
    assert.equal(objects.size, 10);
    broken = "";
    await second.save();
    assert.deepEqual(await second.saved(), names);
    assert.equal(objects.size, 14);

    // A refused upload leaves no object without a record.
    const third = await start();
    refuse = puts + 1;
    await assert.rejects(third.save());
    assert.equal(objects.size, 14 + (await third.saved()).length);
    refuse = -1;
    await third.save();
    assert.deepEqual(await third.saved(), names);
    assert.equal(objects.size, 21);
  } finally {
    await f.close();
    storage.closeAllConnections();
    await new Promise((done) => storage.close(done));
  }
});
