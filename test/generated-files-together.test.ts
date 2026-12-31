// Failures: the files a run made are downloaded one after another; more than
// four are downloaded at once or kept; a file with a credential takes the place
// of a good one; a failed download loses the files before it, or the retry
// saves a file twice; the order changes; two checks at once keep copies.
import test from "node:test";
import assert from "node:assert/strict";
import {
  listGeneratedFiles,
  retainGeneratedFiles,
} from "../src/generated-files.ts";
import type { AgentsAPI } from "../src/provider.ts";
import { enterpriseStorage } from "./enterprise-storage.ts";
import { pageFixture } from "./page-fixture.ts";

test("the files a run made are downloaded together", async (t) => {
  const storage = await enterpriseStorage();
  const f = await pageFixture();
  t.mock.method(console, "warn", () => {});
  const content: Record<string, string> = {};
  const asked: string[] = [];
  let open = 0,
    most = 0,
    broken = "";
  const api = {
    artifactFile: async (_session: string, _turn: string, path: string) => {
      const name = path.split("/").at(-1)!;
      asked.push(name);
      most = Math.max(most, ++open);
      await new Promise((done) => setTimeout(done, 40));
      open--;
      if (name === broken) throw new Error("No download.");
      return Buffer.from(content[name]!);
    },
  } as unknown as AgentsAPI;
  const start = async (files: Record<string, string>) => {
    Object.assign(content, files);
    asked.length = 0;
    most = 0;
    const id = await f.save("run", {
      state: "running",
      phase: "explore",
      sessionId: "s",
      verifierSessionIds: [],
      snapshot: { project: {}, agent: {} },
    });
    const run = await f.store.get("run", id);
    return {
      save: () =>
        retainGeneratedFiles(
          f.store,
          run,
          api,
          "t",
          Object.entries(files).map(([name, text]) => ({
            id: `file-${name}`,
            path: `/workspace/outputs/files/${name}`,
            session_id: "s",
            turn_id: "t",
            size_bytes: Buffer.byteLength(text),
          })),
          ["saved-password"],
        ),
      names: async () =>
        (await listGeneratedFiles(f.store, id)).map((file) => file.name),
    };
  };
  try {
    const three = await start({ "a.csv": "a", "b.csv": "bb", "c.csv": "ccc" });
    await three.save();
    assert.equal(most, 3);
    assert.deepEqual(await three.names(), ["a.csv", "b.csv", "c.csv"]);
    await three.save();
    assert.equal(asked.length, 3);

    // Four are kept. One that is left out gives its place to the next.
    const many = await start({
      "1.csv": "1",
      "2.csv": "has saved-password",
      "3.csv": "3",
      "4.csv": "4",
      "5.csv": "5",
      "6.csv": "6",
    });
    await many.save();
    assert.equal(most, 4);
    assert.deepEqual(await many.names(), ["1.csv", "3.csv", "4.csv", "5.csv"]);
    assert(!asked.includes("6.csv"));

    const failed = await start({ "x.csv": "x", "y.csv": "y", "z.csv": "z" });
    broken = "y.csv";
    await assert.rejects(failed.save(), /No download/);
    assert.deepEqual(await failed.names(), ["x.csv"]);
    broken = "";
    await failed.save();
    assert.deepEqual(await failed.names(), ["x.csv", "y.csv", "z.csv"]);
    assert.equal(asked.filter((name) => name === "x.csv").length, 1);

    const twice = await start({ "p.csv": "p", "q.csv": "q", "r.csv": "r" });
    await Promise.all([twice.save(), twice.save()]);
    assert.deepEqual((await twice.names()).toSorted(), [
      "p.csv",
      "q.csv",
      "r.csv",
    ]);
  } finally {
    await f.close();
    await storage.close();
  }
});
