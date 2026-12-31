// Failures: a repository on a late page is looked for one page at a time; too
// many pages are asked for at once, or pages past the end; a repository outside
// the installation is let in; a page that fails lets a repository in, or keeps
// out one that an earlier page already showed.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { performanceDatabase } from "./performance-database.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { reviewGithub } from "../src/reviews.ts";
import { seal } from "../src/secrets.ts";

const INSTALLATION = 12;

test(
  "a review finds its repository on a late page without waiting for each page",
  { timeout: 120000 },
  async () => {
    const db = await performanceDatabase();
    process.env.DATABASE_URL = db.url;
    process.env.LUX_ENCRYPTION_KEY = randomBytes(32).toString("base64");
    const pool = database();
    const owner = `clerk:user_${randomUUID()}`;
    const store = new PostgresStore(owner, pool);
    const transport = globalThis.fetch;
    let total = 1150,
      failing = 0,
      open = 0,
      most = 0,
      waits = 0;
    const asked: number[] = [];
    globalThis.fetch = async (input) => {
      const url = new URL(String(input));
      assert.equal(url.hostname, "api.github.com");
      const page = Number(url.searchParams.get("page"));
      asked.push(page);
      if (!open++) waits++;
      most = Math.max(most, open);
      await new Promise((resolve) => setTimeout(resolve, 20));
      open--;
      if (page === failing) return new Response("{}", { status: 502 });
      const first = (page - 1) * 100 + 1;
      return Response.json({
        total_count: total,
        repositories: Array.from(
          { length: Math.max(0, Math.min(100, total - first + 1)) },
          (_, index) => ({
            id: first + index,
            full_name: `acme/repo-${first + index}`,
          }),
        ),
      });
    };
    const find = async (repository: string) => {
      asked.length = most = waits = 0;
      await reviewGithub(store, { installationId: INSTALLATION, repository });
    };
    try {
      await db.pool.query(
        `INSERT INTO lux_github_installations(owner,installation_id,account_login,github_user_id,access_box,connected_by)
         VALUES($1,$2,'acme',1,$3,$1)`,
        [
          owner,
          INSTALLATION,
          seal("user-token", `${owner}:${INSTALLATION}:github:access`),
        ],
      );
      await find("acme/repo-7");
      assert.deepEqual(asked, [1], "the first page is enough");

      await find("Acme/Repo-1149");
      assert(waits <= 3, `waited ${waits} times for 12 pages`);
      assert(most <= 8, `${most} pages were asked for at once`);
      assert.deepEqual(
        [...asked].sort((a, b) => a - b),
        Array.from({ length: 12 }, (_, index) => index + 1),
      );

      await assert.rejects(find("acme/elsewhere"), { status: 403 });
      assert.equal(asked.length, 12);

      failing = 5;
      await find("acme/repo-250");
      await assert.rejects(find("acme/repo-900"));

      failing = 0;
      total = 0;
      await assert.rejects(find("acme/repo-1"), { status: 403 });
      assert.equal(asked.length, 1);
      total = 1_000_000;
      await assert.rejects(find("acme/elsewhere"), { status: 403 });
      assert.equal(asked.length, 100);
    } finally {
      globalThis.fetch = transport;
      await pool.end();
      await db.close();
    }
  },
);
