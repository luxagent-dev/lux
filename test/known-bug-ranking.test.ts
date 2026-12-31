// Failures: listing a project's known bugs computes text ranks with no words to
// rank by; the list loses its order (same bug, then same page, then newest); a
// search stops ranking by its words; punctuation alone breaks a search; paging
// repeats or skips a bug.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { performanceDatabase } from "./performance-database.ts";
import { database, PostgresStore } from "../src/postgres.ts";

test(
  "known bugs are ranked by words only when there are words",
  { timeout: 120000 },
  async () => {
    const db = await performanceDatabase();
    process.env.DATABASE_URL = db.url;
    const pool = database();
    const store = new PostgresStore(`clerk:user_${randomUUID()}`, pool);
    const project = async (
      bugs: { title: string; surface?: string; actual?: string }[],
    ) => {
      const projectId = randomUUID();
      const rows = bugs.map((bug) => ({
        id: randomUUID(),
        projectId,
        status: "confirmed",
        surface: "/",
        expected: "It works",
        actual: "It fails",
        fingerprint: bug.title,
        ...bug,
      }));
      await pool.query(
        `INSERT INTO lux_records(owner,kind,id,data)
         SELECT $1,'finding',(bug->>'id')::uuid,bug
         FROM jsonb_array_elements($2::jsonb) WITH ORDINALITY AS bugs(bug,position) ORDER BY position`,
        [store.owner, JSON.stringify(rows)],
      );
      return projectId;
    };
    const titles = async (
      id: string,
      input: Parameters<PostgresStore["searchFindingRoots"]>[1],
    ) => (await store.searchFindingRoots(id, input)).map((bug) => bug.title);
    try {
      const shop = await project([
        { title: "Oldest" },
        { title: "Total", actual: "The checkout total is wrong" },
        { title: "Cart", surface: "/cart" },
        { title: "Newest" },
      ]);
      const newest = ["Newest", "Cart", "Total", "Oldest"];
      assert.deepEqual(await titles(shop, {}), newest);
      assert.deepEqual(await titles(shop, { query: "" }), newest);
      assert.deepEqual(await titles(shop, { query: " ?! " }), newest);
      assert.deepEqual(await titles(shop, { surface: "/cart" }), [
        "Cart",
        "Newest",
        "Total",
        "Oldest",
      ]);
      assert.deepEqual(
        await titles(shop, { surface: "/cart", fingerprint: "Oldest" }),
        ["Oldest", "Cart", "Newest", "Total"],
      );
      assert.deepEqual(await titles(shop, { query: "checkout total" }), [
        "Total",
        "Newest",
        "Cart",
        "Oldest",
      ]);

      const words = Array.from({ length: 150 }, () => randomUUID().slice(0, 8));
      const large = await project(
        Array.from({ length: 1000 }, (_, index) => ({
          title: `Bug ${index}`,
          actual: words.map((word) => word + index).join(" "),
        })),
      );
      const pages = [
        ...(await titles(large, {})).slice(0, 10),
        ...(await titles(large, { cursor: 10 })).slice(0, 10),
      ];
      assert.deepEqual(
        pages,
        Array.from({ length: 20 }, (_, index) => `Bug ${999 - index}`),
      );
      // The fastest of several reads, so a busy computer changes little.
      const fastest = async (query: string) => {
        let best = Infinity;
        for (let read = 0; read < 6; read++) {
          const start = performance.now();
          await store.searchFindingRoots(large, { query });
          best = Math.min(best, performance.now() - start);
        }
        return best;
      };
      const search = await fastest("checkout"),
        list = await fastest("");
      assert(
        list < search / 2,
        `Listing takes ${list.toFixed(1)} ms; a text search takes ${search.toFixed(1)} ms`,
      );
    } finally {
      await pool.end();
      await db.close();
    }
  },
);
