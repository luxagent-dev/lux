// Failures: a project's Files, API tokens, Linear or login section reads the
// whole project first and shows none of it; a missing project, or one from
// another account, opens as an empty list; the order, sizes or saved values
// change; one project's values show in another; a run loses its API tokens.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pageFixture, person } from "./page-fixture.ts";
import { runApiTokens } from "../src/api-credentials.ts";
import { projectSchema } from "../src/domain.ts";

test(
  "a project's sections do not read the project first",
  { timeout: 120000 },
  async (t) => {
    const f = await pageFixture();
    try {
      const project = (name: string, owner = f.workspace) =>
        f.save(
          "project",
          projectSchema.parse({
            name,
            origin: `https://${name}.example.com`,
          }),
          owner,
        );
      const id = await project("shop"),
        bare = await project("bare"),
        theirs = await project("theirs", person());
      const sections = ["files", "api-tokens", "linear", "login-credentials"];
      const get = async (projectId: string, section: string) =>
        (await f.open(`/projects/${projectId}/${section}`)).json();
      const empty = [[], [], null, { configured: false }];
      for (const [index, section] of sections.entries()) {
        assert.deepEqual(await get(id, section), empty[index], section);
        for (const missing of [randomUUID(), theirs, "-".repeat(36)])
          await assert.rejects(
            get(missing, section),
            { status: 404, message: "project not found." },
            section,
          );
      }

      const team = randomUUID();
      const put = async (section: string, body: object) =>
        assert.equal(
          (await f.open(`/projects/${id}/${section}`, { method: "PUT", body }))
            .status,
          200,
          section,
        );
      for (const [index, name] of ["b.txt", "a.txt"].entries())
        await f.pool.query(
          `INSERT INTO lux_files(id,owner,project_id,name,size,sha256,value,created_at)
           VALUES($1,$2,$3,$4,$5,$6,'sealed',now()+make_interval(secs=>$7))`,
          [
            randomUUID(),
            f.workspace,
            id,
            name,
            index + 5,
            "a".repeat(64),
            index,
          ],
        );
      for (const name of ["Zeta", "Alpha"])
        await put("api-tokens", {
          name,
          hosts: [`${name.toLowerCase()}.example.com`],
          value: `secret-${name}`,
        });
      await put("login-credentials", { username: "me", password: "pass" });
      await f.pool.query(
        "INSERT INTO lux_linear_connections(owner,workspace_id,workspace_name,access_box,refresh_box,expires_at) VALUES($1,'lin','Lin','a','b',now()+interval '1 day')",
        [f.workspace],
      );
      await f.pool.query(
        "INSERT INTO lux_linear_project_defaults(owner,project_id,workspace_id,team_id,team_name) VALUES($1,$2,'lin',$3,'Team')",
        [f.workspace, id, team],
      );

      const expected = [
        [
          ["b.txt", 5],
          ["a.txt", 6],
        ],
        ["Alpha", "Zeta"],
        { id: team, name: "Team" },
        { configured: true },
      ];
      for (const [index, section] of sections.entries()) {
        const read = await f.waits(t, `/projects/${id}/${section}`);
        const body = await read.result.json();
        if (section === "files") {
          assert.deepEqual(Object.keys(body[0]).sort(), [
            "id",
            "name",
            "sha256",
            "size",
          ]);
        }
        assert.deepEqual(
          section === "files"
            ? body.map((file: { name: string; size: number }) => [
                file.name,
                file.size,
              ])
            : section === "api-tokens"
              ? body.map((token: { name: string }) => token.name)
              : body,
          expected[index],
          section,
        );
        assert(!JSON.stringify(body).includes("secret-"), section);
        assert(
          !read.statements.some(
            (sql) =>
              sql ===
              "SELECT data FROM lux_records WHERE owner=$1 AND kind=$2 AND id=$3",
          ),
          section,
        );
        assert.deepEqual(await get(bare, section), empty[index], section);
      }
      const tokens = await runApiTokens(
        f.store,
        { id, mcps: [] },
        {
          apiCredentials: ["Zeta"],
          mcpTools: [],
          execution: "openai_hosted",
        },
      );
      assert.match(JSON.stringify(tokens), /secret-Zeta/);
      assert.doesNotMatch(JSON.stringify(tokens), /secret-Alpha/);
      await f.pool.query("DELETE FROM lux_linear_connections WHERE owner=$1", [
        f.workspace,
      ]);
      assert.equal(await get(id, "linear"), null);
    } finally {
      t.mock.restoreAll();
      await f.close();
    }
  },
);
