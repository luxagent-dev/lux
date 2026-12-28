import { test } from "node:test";
import { Pool } from "pg";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { database, PostgresStore } from "../src/postgres.ts";
import {
  saveConnectedWebhook,
  setWebhookMention,
} from "../src/outgoing-webhook.ts";
import {
  deliverDiscordRunThreads,
  discordRunThreadUrl,
} from "../src/discord-run-threads.ts";
import { renderDiscord } from "../src/discord-components.ts";
import { discordNonce } from "../src/discord-messages.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import type { safeRequest } from "../src/network.ts";

test(
  "Discord run thread recovers a lost response and posts one final reply",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async () => {
    const url = process.env.LUX_TEST_DATABASE_URL!;
    assert.match(new URL(url).pathname, /^\/lux_test_[a-z0-9_]+$/);
    const admin = new Pool({ connectionString: url });
    const schema = "run_thread_" + randomUUID().replaceAll("-", "");
    await admin.query("CREATE SCHEMA " + schema);
    const isolated = new URL(url);
    isolated.searchParams.set("options", "-c search_path=" + schema);
    process.env.DATABASE_URL = isolated.toString();
    process.env.APP_ORIGIN = "https://luxagent.dev";
    process.env.LUX_ENCRYPTION_KEY = randomBytes(32).toString("base64");
    process.env.DISCORD_BOT_TOKEN = "test-bot-token";
    process.env.DISCORD_APPLICATION_ID = "123456789012345678";
    const pool = database();
    const directory = new URL("../migrations/", import.meta.url);
    for (const file of (await readdir(directory))
      .filter((name) => name.endsWith(".sql"))
      .sort())
      await pool.query(await readFile(new URL(file, directory), "utf8"));
    const owner = `thread-${randomUUID()}`;
    const store = new PostgresStore(owner);
    try {
      await saveConnectedWebhook(
        store,
        "discord",
        "https://discord.com/api/webhooks/123456789012345678/secret",
        {
          channelName: "Test channel",
          workspaceName: "Test server",
          connectedUserId: "222222222222222222",
          channelId: "333333333333333333",
          guildId: "111111111111111111",
          mentionMe: true,
        },
      );
      await setWebhookMention(store, {
        kind: "discord",
        mentionId: "222222222222222222",
      });
      const projectId = randomUUID();
      const agentId = randomUUID();
      const project = {
        ...projectSchema.parse({ origin: "https://1sc.dev" }),
        id: projectId,
        createdAt: new Date().toISOString(),
      };
      await store.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'project',$2,$3)",
        [owner, projectId, JSON.stringify(project)],
      );
      const agent = {
        ...agentSchema.parse({
          mode: "first",
          projectId,
          name: "1sc [signed-in] bug check",
          task: "Check the site.",
          notificationEvents: ["finding.confirmed", "run.failed"],
        }),
        id: agentId,
        createdAt: new Date().toISOString(),
      };
      await store.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'agent',$2,$3)",
        [owner, agentId, JSON.stringify(agent)],
      );
      const run = await store.insert("run", {
        agentId,
        source: "discord",
        snapshot: {
          agent,
          project,
        },
        state: "queued",
        phase: "explore",
        actions: 0,
        deadline: Date.now() + 600000,
        verifierSessionIds: [],
        cleanPasses: 0,
        discoveryVersion: 0,
      });
      const channel = "333333333333333333";
      const messages = new Map<
        string,
        {
          id: string;
          content: string;
          components?: unknown[];
          author: { id: string };
        }[]
      >();
      const threads = new Set<string>();
      let lostRoot = true;
      let lostFinal = true;
      let counter = 1n;
      let lostDelete = true;
      const response = (status: number, value: unknown = {}) => ({
        status,
        headers: {},
        bytes: Buffer.from(JSON.stringify(value)),
        cookies: [],
      });
      const slug = (
        await store.query("SELECT lux_workspace_slug($1) AS slug", [
          store.owner,
        ])
      ).rows[0].slug;
      const send: typeof safeRequest = async (target, options) => {
        const path = new URL(target).pathname;
        if (path.startsWith("/api/webhooks/"))
          return response(200, { channel_id: channel });
        const threadMatch = path.match(
          /^\/api\/v10\/channels\/(\d+)\/messages\/(\d+)\/threads$/,
        );
        if (threadMatch && options.method === "POST") {
          threads.add(threadMatch[2]!);
          return response(201, { id: threadMatch[2] });
        }
        const channelMatch = path.match(/^\/api\/v10\/channels\/(\d+)$/);
        if (channelMatch)
          return response(threads.has(channelMatch[1]!) ? 200 : 404);
        const messageMatch = path.match(
          /^\/api\/v10\/channels\/(\d+)\/messages(?:\/(\d+))?$/,
        );
        assert(messageMatch, target);
        const key = messageMatch[1]!;
        const rows = messages.get(key) || [];
        if (options.method === "DELETE") {
          const index = rows.findIndex((item) => item.id === messageMatch[2]);
          if (index < 0) return response(404);
          rows.splice(index, 1);
          if (lostDelete) {
            lostDelete = false;
            throw Error(
              "Response lost after Discord deleted the empty activity.",
            );
          }
          return response(204);
        }
        if (options.method === "PATCH") {
          const row = rows.find((item) => item.id === messageMatch[2]);
          assert(row);
          const body = JSON.parse(String(options.body));
          assert([1 << 2, 1 << 15].includes(body.flags));
          row.content = body.content || "";
          row.components = body.components || row.components;
          return response(200, row);
        }
        if (options.method === "POST") {
          const body = JSON.parse(String(options.body));
          if (body.flags === 1 << 15) {
            assert.match(
              JSON.stringify(body.components),
              /activity|bugs? found|The run couldn’t start|Blocked|Worker could not recover/,
            );
          } else {
            assert.equal(body.components[0].components[0].label, "View run");
            const link = new URL(body.components[0].components[0].url);
            assert.equal(link.origin, "https://luxagent.dev");
            assert.match(
              link.pathname,
              new RegExp(`^/${slug}/run/[1-9][0-9]*$`),
            );
            assert.equal(link.search + link.hash, "");
            assert(body.content.includes(body.components[0].components[0].url));
          }
          if (key === channel) assert.equal(body.flags, 1 << 2);
          const row = {
            id: String((BigInt(Date.now() - 1420070400000) << 22n) + counter++),
            content: body.content || "",
            components: body.components,
            author: { id: process.env.DISCORD_APPLICATION_ID! },
          };
          rows.unshift(row);
          messages.set(key, rows);
          if (key === channel && lostRoot) {
            lostRoot = false;
            throw new Error(
              "Response lost after Discord accepted the message.",
            );
          }
          if (
            key !== channel &&
            ((body.content || "").includes("Run result:") ||
              JSON.stringify(body.components).includes("1 bug found")) &&
            lostFinal
          ) {
            lostFinal = false;
            throw new Error(
              "Response lost after Discord accepted the final reply.",
            );
          }
          return response(200, row);
        }
        assert.equal(options.method, "GET");
        return response(200, rows);
      };
      assert.equal(await deliverDiscordRunThreads(1, send), 0);
      assert.equal(messages.get(channel)?.length, 1);
      assert.equal(
        messages.get(channel)![0]!.content,
        `[Queued: 1sc \\[signed-in\\] bug check](https://luxagent.dev/${slug}/run/1)`,
      );
      await pool.query(
        "UPDATE lux_discord_run_threads SET next_attempt_at=now() WHERE run_id=$1",
        [run.id],
      );
      assert.equal(await deliverDiscordRunThreads(1, send), 1);
      assert(threads.has(messages.get(channel)![0]!.id));
      await store.update("run", run.id, { state: "running" });
      assert.equal(await deliverDiscordRunThreads(1, send), 1);
      assert.equal(
        messages.get(channel)![0]!.content,
        `[Running: 1sc \\[signed-in\\] bug check](https://luxagent.dev/${slug}/run/1)`,
      );
      assert.equal(messages.get(messages.get(channel)![0]!.id)?.length || 0, 0);
      // Activity needs summaries even when the private blob is unavailable.
      const summaryId = randomUUID();
      await store.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'evidence',$2,$3)",
        [
          owner,
          summaryId,
          JSON.stringify({
            id: summaryId,
            runId: run.id,
            kind: "browser",
            phase: "explore",
            createdAt: new Date().toISOString(),
            action: { action: "navigate" },
            observation: { url: "https://1sc.dev/sign-in" },
            blob: { key: "unreadable", hash: "unreadable" },
          }),
        ],
      );
      await store.insert("event", {
        runId: run.id,
        message: "Opened sign-in",
        details: {
          tool: "browser",
          phase: "explore",
          outcome: "recorded",
          evidenceIds: [],
        },
      });
      await store.update("run", run.id, { actions: 1 });
      assert.equal(
        await deliverDiscordRunThreads(1, send),
        1,
        JSON.stringify(
          (
            await store.query(
              "SELECT last_error FROM lux_discord_run_threads WHERE run_id=$1",
              [run.id],
            )
          ).rows,
        ),
      );
      const activityMessage = messages.get(messages.get(channel)![0]!.id)![0]!;
      assert.match(
        JSON.stringify(activityMessage.components),
        /Opened sign-in/,
      );
      // Native paging is owned by the reader; a live update must not reset it.
      activityMessage.components = [
        ...activityMessage.components!,
        {
          type: 1,
          components: [
            {
              type: 2,
              label: "Newer",
              disabled: false,
              custom_id: `lux:activity:${run.id}:0`,
            },
          ],
        },
      ];
      const pagedHistory = JSON.stringify(activityMessage.components);
      await store.update("run", run.id, { actions: 2, state: "running" });
      assert.equal(await deliverDiscordRunThreads(1, send), 1);
      assert.match(JSON.stringify(activityMessage.components), /Newer/);
      assert.equal(JSON.stringify(activityMessage.components), pagedHistory);
      const findingId = randomUUID();
      await store.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'finding',$2,$3)",
        [
          owner,
          findingId,
          JSON.stringify({
            runId: run.id,
            status: "confirmed",
            title: "Confirmed issue",
            severity: "high",
            expected: "Expected result",
            actual: "Observed failure",
            steps: "Reproduce the issue",
            id: findingId,
          }),
        ],
      );
      const { queueReportedFinding } =
        await import("../src/outgoing-webhook.ts");
      await queueReportedFinding(store, { id: findingId, status: "confirmed" });
      assert.equal(
        (
          await store.query(
            "SELECT count(*)::int AS count FROM lux_webhook_deliveries WHERE owner=$1",
            [owner],
          )
        ).rows[0].count,
        1,
      );
      await store.update("run", run.id, { state: "completed", actions: 3 });
      assert.equal(await deliverDiscordRunThreads(1, send), 0);
      await pool.query(
        "UPDATE lux_discord_run_threads SET next_attempt_at=now() WHERE run_id=$1",
        [run.id],
      );
      assert.equal(await deliverDiscordRunThreads(1, send), 1);
      const thread = messages.get(messages.get(channel)![0]!.id)!;
      assert.equal(
        await discordRunThreadUrl(store, run.id),
        `https://discord.com/channels/111111111111111111/${messages.get(channel)![0]!.id}`,
      );
      assert.equal(
        await discordRunThreadUrl(new PostgresStore("other-owner"), run.id),
        null,
      );
      const fixRun = await store.insert("run", {
        ...run,
        state: "queued",
        fixCheck: {
          findingId,
          sourceRunId: run.id,
          assertion: { field: "status", operator: "equals", value: 200 },
          sourceContext: "saved",
          target: { kind: "http", url: "https://1sc.dev" },
          steps: [
            { kind: "http", action: { url: "https://1sc.dev", method: "GET" } },
          ],
        },
      });
      assert.equal(
        (
          await store.query(
            "SELECT count(*)::int AS n FROM lux_discord_run_threads WHERE run_id=$1",
            [fixRun.id],
          )
        ).rows[0].n,
        0,
      );
      assert.equal(
        await discordRunThreadUrl(store, fixRun.id),
        await discordRunThreadUrl(store, run.id),
      );
      assert.equal(thread.length, 2);
      assert(
        thread.some((m) => JSON.stringify(m.components).includes("activity")),
      );
      assert.match(JSON.stringify(thread[0]!.components), /1 bug found/);
      assert.match(JSON.stringify(thread[0]!.components), /1 bug found/);
      assert(
        !JSON.stringify(thread[0]!.components).includes(
          "<@222222222222222222>",
        ),
      );
      await store.update("run", run.id, { state: "completed" });
      assert.equal(await deliverDiscordRunThreads(1, send), 0);
      assert.equal(thread.length, 2);
      const blocked = await store.insert("run", {
        agentId,
        source: "discord",
        snapshot: run.snapshot,
        state: "queued",
        phase: "explore",
        actions: 0,
        deadline: Date.now() + 600000,
        verifierSessionIds: [],
        cleanPasses: 0,
        discoveryVersion: 0,
      });
      await store.update("run", blocked.id, {
        state: "blocked",
        error: "OpenAI usage_limit_exceeded: Provider billing limit reached.",
      });
      assert.equal(await deliverDiscordRunThreads(1, send), 1);
      const blockedThread = messages.get(messages.get(channel)![0]!.id)!;
      assert.match(
        JSON.stringify(blockedThread[0]!.components),
        /The run couldn’t start/,
      );
      assert.match(
        JSON.stringify(blockedThread[0]!.components),
        /<@222222222222222222>/,
      );
      assert.match(
        JSON.stringify(blockedThread[0]!.components),
        /Testing stopped early\. The reason is in Lux\./,
      );
      assert(!blockedThread[0]!.content.includes("about $0.00"));
      // Simulate an empty activity message delivered by the previous release.
      const legacy = renderDiscord(
        {
          text: "",
          card: {
            kind: "activity",
            run: blocked,
            events: [],
            total: 0,
            page: 0,
          },
        },
        "https://luxagent.dev",
        discordNonce(blocked.id, "activity"),
      );
      blockedThread.push({
        id: String((BigInt(Date.now() - 1420070400000) << 22n) + counter++),
        content: "",
        components: legacy.components,
        author: { id: process.env.DISCORD_APPLICATION_ID },
      });
      await store.update("run", blocked.id, {
        state: "failed",
        error: "Anthropic server_error: Anthropic stopped: budget_reached",
      });
      assert.equal(await deliverDiscordRunThreads(1, send), 0);
      await pool.query(
        "UPDATE lux_discord_run_threads SET next_attempt_at=now() WHERE run_id=$1",
        [blocked.id],
      );
      assert.equal(await deliverDiscordRunThreads(1, send), 1);
      assert.equal(blockedThread.length, 2);
      const failure = JSON.stringify(blockedThread[0]!.components);
      assert.match(failure, /Anthropic stopped at its budget limit/);
      assert.match(failure, /No activity was recorded/);
      assert.match(failure, /No findings were saved/);
      assert(!failure.includes("Refresh"));
      assert(!failure.includes("budget_reached"));
      assert.equal((failure.match(/View report/g) || []).length, 1);
      assert(
        !blockedThread.some((item) =>
          JSON.stringify(item.components).includes("No recorded activity yet"),
        ),
      );
      await store.update("run", blocked.id, { state: "failed" });
      assert.equal(await deliverDiscordRunThreads(1, send), 0);
      assert.equal(blockedThread.length, 2);
      if (process.env.LUX_DISCORD_FAILURE_EVIDENCE)
        await writeFile(
          process.env.LUX_DISCORD_FAILURE_EVIDENCE,
          JSON.stringify(
            {
              scenario:
                "A failed run reaches Anthropic's budget with no recorded activity or saved findings; a legacy empty activity card is removed despite a lost DELETE response.",
              transport:
                "Intercepted Discord HTTP responses; no live messages or paid runs.",
              result: blockedThread[0],
              remainingMessages: blockedThread.length,
              recoveredLostDelete: !lostDelete,
              repeatedDeliveryCount: 0,
            },
            null,
            2,
          ) + "\n",
        );
      assert.match(
        JSON.stringify(blockedThread[0]!.components),
        /The run couldn’t start/,
      );
      assert.match(
        JSON.stringify(blockedThread[0]!.components),
        /Review retry/,
      );
      assert.equal(
        (
          await store.query(
            "SELECT count(*)::int AS count FROM lux_webhook_deliveries WHERE owner=$1",
            [owner],
          )
        ).rows[0].count,
        1,
      );
      // A blocked run can have found bugs first. The channel shows only the
      // headline, so it must name them.
      const blockedWithBugs = await store.insert("run", {
        agentId,
        source: "discord",
        snapshot: run.snapshot,
        state: "running",
        phase: "explore",
        actions: 108,
        deadline: Date.now() + 600000,
        verifierSessionIds: [],
        cleanPasses: 0,
        discoveryVersion: 0,
      });
      for (const title of ["Saved theme is lost", "Copy skips a color"])
        await store.insert("finding", {
          projectId,
          runId: blockedWithBugs.id,
          title,
          status: "suspected",
          severity: "medium",
          surface: "https://1sc.dev/compare",
          impact: "The visitor loses the theme they made.",
          suggestedFix: "Save the theme before leaving the page.",
          expected: "The theme is kept.",
          actual: "The theme is gone.",
          steps: "Make a theme, open Compare and go back.",
          basis: "Autonomous report",
          fingerprint: randomUUID(),
          evidenceIds: [randomUUID()],
        });
      await store.update("run", blockedWithBugs.id, {
        state: "blocked",
        blockers: ["The browser crashed once while loading /compare."],
        error: "The browser crashed once while loading /compare.",
        completedAt: new Date().toISOString(),
      });
      assert.equal(await deliverDiscordRunThreads(1, send), 1);
      const root = messages.get(channel)![0]!;
      const bugsCard = JSON.stringify(messages.get(root.id)![0]!.components);
      assert.match(root.content, /2 bugs found before the run stopped/);
      assert.match(bugsCard, /2 bugs found before the run stopped/);
      assert.match(bugsCard, /The browser crashed once/);
    } finally {
      await pool.query("DELETE FROM lux_discord_run_threads WHERE owner=$1", [
        owner,
      ]);
      await pool.query("DELETE FROM lux_webhooks WHERE owner=$1", [owner]);
      await pool.query("DELETE FROM lux_records WHERE owner=$1", [owner]);
      await pool.end();
      await admin.query("DROP SCHEMA " + schema + " CASCADE");
      await admin.end();
    }
  },
);
