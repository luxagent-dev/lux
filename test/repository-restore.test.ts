// Failures: connecting GitHub again asks about lost repositories one after
// another, and checks the same connection again for each; too many questions are
// open at once; a repository that GitHub refuses, or that has a new owner, comes
// back; one refusal keeps the others away; a renamed one keeps its old name;
// GitHub is asked after the person who connected it left.
import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { performanceDatabase } from "./performance-database.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { restoreRepositoryAccess } from "../src/private-repositories.ts";
import { seal } from "../src/secrets.ts";

const INSTALLATION = 12;
const COUNT = 20;

test(
  "lost repositories come back together after GitHub is connected again",
  { timeout: 120000 },
  async () => {
    const db = await performanceDatabase();
    Object.assign(process.env, {
      DATABASE_URL: db.url,
      LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
      LUX_PRIVATE_REPOSITORIES: "on",
      GITHUB_APP_ID: "1234",
      GITHUB_APP_PRIVATE_KEY: generateKeyPairSync("rsa", {
        modulusLength: 2048,
      }).privateKey.export({ type: "pkcs8", format: "pem" }),
    });
    const pool = database();
    const owner = `clerk:user_${randomUUID()}`;
    const store = new PostgresStore(owner, pool);
    const transport = globalThis.fetch;
    const refused = 3,
      transferred = 5,
      renamed = 7;
    let open = 0,
      most = 0,
      asked = 0;
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const { hostname, pathname } = new URL(request.url);
      assert.equal(hostname, "api.github.com");
      asked++;
      open++;
      most = Math.max(most, open);
      await new Promise((resolve) => setTimeout(resolve, 10));
      open--;
      if (pathname === `/app/installations/${INSTALLATION}/access_tokens`) {
        const body = (await request.json()) as { repository_ids: number[] };
        return Response.json({
          token: "one-repository",
          permissions: { contents: "read" },
          repositories: body.repository_ids.map((id) => ({ id })),
        });
      }
      assert.equal(request.headers.get("authorization"), "Bearer user-token");
      const id = Number(pathname.split("/").at(-1));
      if (id === refused) return new Response("{}", { status: 404 });
      return Response.json({
        id,
        full_name: id === renamed ? "acme/new-name" : `acme/repo-${id}`,
        private: true,
        owner: { id: id === transferred ? 999 : 100 },
      });
    };
    const lose = async () => {
      await db.pool.query("DELETE FROM lux_private_repositories");
      await db.pool.query("DELETE FROM lux_records");
      for (let id = 1; id <= COUNT; id++) {
        const project = randomUUID();
        await db.pool.query(
          "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'project',$2,$3)",
          [
            owner,
            project,
            {
              id: project,
              name: `acme/repo-${id}`,
              origin: `https://github.com/acme/repo-${id}`,
              privateRepository: { lost: "Gone" },
            },
          ],
        );
        await db.pool.query(
          `INSERT INTO lux_private_repositories(owner,project_id,installation_id,repository_id,repository_owner_id,repository_name,added_by,lost_at,lost_reason)
           VALUES($1,$2,11,$3,100,$4,$1,now(),'Gone')`,
          [owner, project, id, `acme/repo-${id}`],
        );
      }
    };
    const lost = async () =>
      (
        await db.pool.query(
          "SELECT repository_id::int AS id FROM lux_private_repositories WHERE lost_at IS NOT NULL ORDER BY repository_id",
        )
      ).rows.map((row) => row.id);
    const connect = (connectedBy: string) =>
      db.pool.query(
        `INSERT INTO lux_github_installations(owner,installation_id,account_login,github_user_id,access_box,connected_by)
         VALUES($1,$2,'acme',1,$3,$4) ON CONFLICT(owner,installation_id) DO UPDATE SET connected_by=$4`,
        [
          owner,
          INSTALLATION,
          seal("user-token", `${owner}:${INSTALLATION}:github:access`),
          connectedBy,
        ],
      );
    try {
      await lose();
      await connect(owner);
      let connectionReads = 0;
      const query = store.query.bind(store);
      store.query = async (...args: Parameters<typeof query>) => {
        if (/FROM lux_github_installations/.test(args[0])) connectionReads++;
        return query(...args);
      };
      await restoreRepositoryAccess(store, INSTALLATION);
      store.query = query;
      assert.deepEqual(await lost(), [refused, transferred]);
      assert.equal(connectionReads, 2, "the connection and its token");
      assert(most > 2 && most <= 8, `${most} questions were open at once`);
      const { rows } = await db.pool.query(
        "SELECT data->>'name' AS name,data->>'origin' AS origin,data->'privateRepository' AS access FROM lux_records WHERE data->>'name'='acme/new-name'",
      );
      assert.deepEqual(rows, [
        {
          name: "acme/new-name",
          origin: "https://github.com/acme/new-name",
          access: {},
        },
      ]);

      await lose();
      await connect(`clerk:user_${randomUUID()}`);
      asked = 0;
      await restoreRepositoryAccess(store, INSTALLATION);
      assert.equal((await lost()).length, COUNT);
      assert.equal(asked, 0);
    } finally {
      globalThis.fetch = transport;
      await pool.end();
      await db.close();
    }
  },
);
