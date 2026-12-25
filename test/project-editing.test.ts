// Editing a project can fail by dropping unsent fields, overwriting a newer
// edit, changing what a running agent can reach, removing an MCP tool an agent
// still uses, taking another project's URL or name, or being missing from MCP.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { authenticateCustomer, createToken } from "../src/customer-access.ts";
import { customerRequest } from "../src/customer-requests.ts";
import { callCustomerTool } from "../src/customer-mcp.ts";
import { hostedAPI } from "../src/hosted-api.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { migrate } from "../scripts/migrate.ts";

test(
  "projects can be edited through the API and MCP without losing access rules",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async () => {
    const url = process.env.LUX_TEST_DATABASE_URL!;
    assert.match(new URL(url).pathname, /^\/lux_test_[a-z0-9_]+$/);
    const schema = `projects_${randomUUID().replaceAll("-", "")}`;
    const admin = new Pool({ connectionString: url });
    await admin.query(`CREATE SCHEMA ${schema}`);
    const isolated = new URL(url);
    isolated.searchParams.set("options", `-c search_path=${schema}`);
    process.env.DATABASE_URL = isolated.toString();
    process.env.APP_ORIGIN = "https://lux.test";
    process.env.LUX_CSRF_SECRET = "project-edit-secret";
    process.env.LUX_ENCRYPTION_KEY = Buffer.alloc(32, 1).toString("base64");
    const pool = database();
    await migrate(pool);
    const owner = `clerk:projects_${randomUUID()}`;
    const store = new PostgresStore(owner);
    try {
      const created = await createToken(store, {
        name: "Project edits",
        scopes: ["read", "write"],
        expiresInDays: 1,
      });
      const access = await authenticateCustomer(
        new Request("https://lux.test/api/v1", {
          headers: { authorization: `Bearer ${created.token}` },
        }),
      );
      const api = (
        path: string,
        method = "GET",
        body?: unknown,
        headers: Record<string, string> = {},
      ) =>
        customerRequest(
          new Request(`https://lux.test/api/v1${path}`, {
            method,
            headers: {
              "content-type": "application/json",
              "idempotency-key": randomUUID(),
              ...headers,
            },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          }),
          access,
          (request, s) => hostedAPI(request, owner, access, s),
        );
      // Errors reach the caller as thrown errors with an HTTP status.
      const refused = async (response: Promise<Response>, status: number) => {
        try {
          await response;
        } catch (error) {
          const actual = (error as { status?: number }).status ?? 400;
          assert.equal(actual, status, String(error));
          return String(error);
        }
        assert.fail(`Expected HTTP ${status}.`);
      };
      const mcps = [
        {
          name: "logs",
          url: "https://logs.example.test/mcp",
          tools: ["search", "count"],
          readOnlyTools: ["search", "count"],
        },
      ];
      const project = await (
        await api("/projects", "POST", {
          name: "Docs",
          origin: "https://docs.example.test",
          notes: "Published sites use *.mintlify.app.",
          references: ["https://docs.example.test/guide"],
          mcps,
        })
      ).json();
      await api("/projects", "POST", {
        name: "Other",
        origin: "https://other.example.test",
      });
      const agent = await store.insert("agent", {
        projectId: project.id,
        name: "Docs agent",
        task: "Check the docs.",
        mcpTools: ["logs/search"],
      } as never);

      // Notes change through MCP; unsent fields stay.
      const read = await api(`/projects/${project.id}`);
      const etag = read.headers.get("etag")!;
      assert.match(etag, /^"[0-9a-f]+"$/);
      const viaMcp = await callCustomerTool(
        "lux_patch_projects_by_id",
        {
          id: project.id,
          idempotencyKey: randomUUID(),
          body: { notes: "Published sites use *.mintlify.site." },
        },
        access,
      );
      assert(!viaMcp.isError, JSON.stringify(viaMcp.content));
      const edited = await (await api(`/projects/${project.id}`)).json();
      assert.equal(edited.notes, "Published sites use *.mintlify.site.");
      assert.equal(edited.name, "Docs");
      assert.deepEqual(edited.references, ["https://docs.example.test/guide"]);
      assert.deepEqual(edited.mcps, mcps);

      // A stale revision is refused; the current one saves.
      await refused(
        api(
          `/projects/${project.id}`,
          "PATCH",
          { name: "Docs site" },
          { "if-match": etag },
        ),
        412,
      );
      const fresh = (await api(`/projects/${project.id}`)).headers.get("etag")!;
      const renamed = await api(
        `/projects/${project.id}`,
        "PATCH",
        { name: "Docs site" },
        { "if-match": fresh },
      );
      assert.equal(renamed.status, 200);
      assert.equal((await renamed.json()).name, "Docs site");

      // Another project's URL or name, an empty change and unknown fields fail.
      for (const [body, status] of [
        [{ origin: "https://other.example.test" }, 409],
        [{ name: "other" }, 409],
        [{}, 400],
        [{ id: randomUUID() }, 400],
      ] as const)
        await refused(api(`/projects/${project.id}`, "PATCH", body), status);

      // An agent's selected MCP tool must stay available.
      assert.match(
        await refused(
          api(`/projects/${project.id}`, "PATCH", {
            mcps: [{ ...mcps[0], tools: ["count"], readOnlyTools: ["count"] }],
          }),
          400,
        ),
        /MCP tools configured/,
      );

      // A project saved before connection names had to differ can still be
      // edited. The rule applies once an edit changes its connections.
      const twins = [
        mcps[0],
        { ...mcps[0], url: "https://archive.example.test/mcp" },
      ];
      await store.update("project", project.id, { mcps: twins } as never);
      for (const body of [
        { notes: "Two connections share a name." },
        { name: "Docs archive", mcps: twins },
      ])
        assert.equal(
          (await api(`/projects/${project.id}`, "PATCH", body)).status,
          200,
        );
      for (const changed of [
        [twins[0], { ...twins[1], url: "https://moved.example.test/mcp" }],
        [...twins, { ...mcps[0], name: "metrics" }],
      ])
        assert.match(
          await refused(
            api(`/projects/${project.id}`, "PATCH", { mcps: changed }),
            400,
          ),
          /Use each MCP connection name once/,
        );
      // The oldest connections also lack readOnlyTools.
      await pool.query(
        `UPDATE lux_records SET data=jsonb_set(data,'{mcps}',(
           SELECT jsonb_agg(c-'readOnlyTools') FROM jsonb_array_elements(data->'mcps') c))
         WHERE owner=$1 AND kind='project' AND id=$2`,
        [owner, project.id],
      );
      assert.equal(
        (await api(`/projects/${project.id}`, "PATCH", { name: "Docs old" }))
          .status,
        200,
      );
      const separate = [twins[0], { ...twins[1], name: "archive" }];
      const renamedConnection = await (
        await api(`/projects/${project.id}`, "PATCH", { mcps: separate })
      ).json();
      assert.deepEqual(renamedConnection.mcps, separate);
      await api(`/projects/${project.id}`, "PATCH", {
        name: "Docs site",
        mcps,
      });

      // While a run is active, notes change but reachable targets do not.
      await store.insert("run", {
        agentId: agent.id,
        state: "running",
        snapshot: {
          project: await store.get("project", project.id),
          agent,
        },
      } as never);
      assert.equal(
        (
          await api(`/projects/${project.id}`, "PATCH", {
            notes: "Notes can change during a run.",
          })
        ).status,
        200,
      );
      assert.match(
        await refused(
          api(`/projects/${project.id}`, "PATCH", {
            origin: "https://docs2.example.test",
          }),
          409,
        ),
        /Stop project runs/,
      );

      const final = await (await api(`/projects/${project.id}`)).json();
      await mkdir("test-results", { recursive: true });
      await writeFile(
        "test-results/project-editing.json",
        JSON.stringify(
          {
            name: final.name,
            origin: final.origin,
            notes: final.notes,
            references: final.references,
            mcps: final.mcps,
          },
          null,
          2,
        ),
      );
      assert.equal(final.origin, "https://docs.example.test");
      assert.equal(final.notes, "Notes can change during a run.");
    } finally {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  },
);
