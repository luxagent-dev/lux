// Failures: shared projects load per agent; deduplication changes choice order,
// targets or approval revisions; a missing or foreign project is accepted.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { database, PostgresStore } from "../src/postgres.ts";
import { projectSchema, agentSchema } from "../src/domain.ts";
import type { Records } from "../src/domain.ts";
import { prepareChatRun, chatAgentRevision } from "../src/chat-run.ts";
import { migrate } from "../scripts/migrate.ts";

test(
  "chat choices read each shared project once and keep approval identity",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const url = new URL(process.env.LUX_TEST_DATABASE_URL!);
    assert.match(url.pathname, /^\/lux_test_/);
    const admin = new Pool({ connectionString: url.href });
    const schema = "chat_projects_" + randomUUID().replaceAll("-", "");
    await admin.query(`CREATE SCHEMA ${schema}`);
    url.searchParams.set("options", "-c search_path=" + schema);
    process.env.DATABASE_URL = url.href;
    process.env.APP_ORIGIN = "https://lux.example";
    const pool = database(),
      store = new PostgresStore("chat-project-probe", pool);
    try {
      await migrate(pool);
      const projects: Records["project"][] = [];
      for (const host of ["first", "second"])
        projects.push(
          await store.insert(
            "project",
            projectSchema.parse({ origin: `https://${host}.example.test` }),
          ),
        );
      for (let i = 0; i < 25; i++)
        await store.insert(
          "agent",
          agentSchema.parse({
            name: `Agent ${i}`,
            task: "Check the app",
            projectId: projects[i % 2]!.id,
          }),
        );
      const agents = await store.list("agent");
      let reads = 0;
      const get = PostgresStore.prototype.get;
      t.mock.method(
        PostgresStore.prototype,
        "get",
        async function (this: PostgresStore, kind: keyof Records, id: string) {
          if (kind === "project") reads++;
          return get.call(this, kind, id);
        },
      );
      const input = {
        kind: "discord" as const,
        userId: "user",
        workspaceId: "guild",
        channelId: "channel",
        messageId: "message",
        text: "agents",
      };
      const result = await prepareChatRun(input, store.owner);
      assert.equal(result.kind, "choices");
      if (result.kind !== "choices") throw Error("Expected choices");
      assert.equal(reads, 2);
      assert.deepEqual(
        result.agents.map((a) => a.id),
        agents.map((a) => a.id),
      );
      for (let i = 0; i < agents.length; i++) {
        const agent = agents[i]!,
          project = projects.find((p) => p.id === agent.projectId)!;
        assert.equal(result.agents[i]!.target, project.origin);
        assert.equal(
          result.agents[i]!.revision,
          chatAgentRevision(agent, project),
        );
      }
      await store.query(
        "DELETE FROM lux_records WHERE owner=$1 AND kind='project' AND id=$2",
        [store.owner, projects[0]!.id],
      );
      await assert.rejects(
        prepareChatRun(input, store.owner),
        /project not found/,
      );
      await mkdir("test-results", { recursive: true });
      await writeFile(
        "test-results/chat-project-reads.json",
        JSON.stringify({
          command: "node --test test/chat-project-reads.test.ts",
          choices: 25,
          projectReads: 2,
          approvalIdentityPreserved: true,
        }) + "\n",
      );
    } finally {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  },
);
