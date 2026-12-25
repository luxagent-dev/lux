// Failure modes: a hosted run starts without the token its tool connection
// needs; a connection gets a token saved for another one, including when an
// older project has two with the same name; such a run stops starting.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { S3Client } from "@aws-sdk/client-s3";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { agentSchema, MODEL, projectSchema } from "../src/domain.ts";
import { hostedAPI } from "../src/hosted-api.ts";
import { enqueue } from "../src/hosted-runs.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { seal } from "../src/secrets.ts";
import { reconcileVanillaRun } from "../src/vanilla.ts";

type SentTool = {
  transport?: { server_url?: string; authorization?: string };
};

test(
  "a saved hosted run sends each token only to its own connection",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const url = new URL(process.env.LUX_TEST_DATABASE_URL!);
    assert.match(url.pathname, /^\/lux_test_[a-z0-9_]+$/);
    const admin = new Pool({ connectionString: url.href });
    const schema = `connection_tokens_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE SCHEMA ${schema}`);
    url.searchParams.set("options", `-c search_path=${schema}`);
    Object.assign(process.env, {
      DATABASE_URL: url.href,
      APP_ORIGIN: "https://lux.test",
      LUX_RUNTIME: "hosted",
      LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
      LUX_CSRF_SECRET: "test-only",
      NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "test",
      CLERK_SECRET_KEY: "test",
      CLERK_WEBHOOK_SIGNING_SECRET: "test",
      CRON_SECRET: "test",
      S3_BUCKET: "test",
      AWS_REGION: "us-east-1",
    });
    const pool = database();
    t.after(async () => {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    });
    const sessions: { agent: { tools: SentTool[] } }[] = [];
    t.mock.method(S3Client.prototype, "send", async () => ({}));
    t.mock.method(
      globalThis,
      "fetch",
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const request = new Request(input, init);
        const { hostname, pathname } = new URL(request.url);
        assert.equal(hostname, "api.openai.com");
        if (pathname.includes("/models/")) return Response.json({ id: MODEL });
        if (request.method === "POST" && pathname === "/v1/agents/sessions") {
          sessions.push(await request.json());
          return Response.json({
            id: `session_${randomUUID()}`,
            status: "running",
            usage: null,
          });
        }
        return Response.json({ data: [], has_more: false });
      },
    );
    await migrate(pool);

    // The authorization one started run sends to each connection address.
    const start = async (names: [string, string]) => {
      const store = new PostgresStore(`clerk:tokens_${randomUUID()}`);
      await store.query(
        "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
        [store.owner, seal("sk-test-never-real", `${store.owner}:openai`)],
      );
      const project = await store.insert(
        "project",
        projectSchema.parse({ origin: "https://example.com" }),
      );
      const hosts = ["one.example.com", "two.example.com"];
      for (const [index, host] of hosts.entries())
        await hostedAPI(
          new Request(
            `https://lux.test/api/v1/projects/${project.id}/api-tokens`,
            {
              method: "PUT",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                name: `Token ${index}`,
                value: `value-${index}-for-its-own-host`,
                hosts: [host],
              }),
            },
          ),
          store.owner,
          { id: "test", owner: store.owner, scopes: ["credentials"] },
        );
      const connection = { tools: ["find"], readOnlyTools: ["find"] };
      // Saved directly, like projects from before names had to differ.
      await store.update("project", project.id, {
        mcps: [
          ...hosts.map((host, index) => ({
            ...connection,
            name: names[index]!,
            url: `https://${host}/mcp`,
            apiToken: `Token ${index}`,
          })),
          {
            ...connection,
            name: "open",
            url: "https://open.example.com/mcp",
          },
        ],
      });
      const agent = await store.insert(
        "agent",
        agentSchema.parse({
          projectId: project.id,
          mode: "vanilla",
          model: MODEL,
          mcpTools: [...new Set([...names, "open"])].map(
            (name) => `${name}/find`,
          ),
        }),
      );
      const run = await enqueue(
        store,
        agent.id,
        false,
        undefined,
        "api",
        "customer_key",
      );
      const before = sessions.length;
      await reconcileVanillaRun(store, run.id);
      assert.equal(sessions.length, before + 1, "The run starts one session.");
      return Object.fromEntries(
        sessions
          .at(-1)!
          .agent.tools.flatMap(({ transport }) =>
            transport?.server_url?.endsWith(".example.com/mcp")
              ? [[transport.server_url, transport.authorization]]
              : [],
          ),
      );
    };
    const expected = {
      "https://one.example.com/mcp": "Bearer value-0-for-its-own-host",
      "https://two.example.com/mcp": "Bearer value-1-for-its-own-host",
      "https://open.example.com/mcp": undefined,
    };
    assert.deepEqual(await start(["logs", "docs"]), expected);
    assert.deepEqual(await start(["logs", "logs"]), expected);
  },
);
