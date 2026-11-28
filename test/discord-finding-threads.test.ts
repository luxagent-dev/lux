// Failures: lost root/detail responses duplicate notifications; thread creation
// times out after success; unrelated runs' screenshots leak; permission errors
// are hidden; finding messages drift between run and webhook delivery.
import test from "node:test";
import { Pool } from "pg";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { database, PostgresStore } from "../src/postgres.ts";
import {
  saveConnectedWebhook,
  deliverPendingWebhooks,
  queueReportedFinding,
} from "../src/outgoing-webhook.ts";
import { deliverDiscordFinding } from "../src/discord-finding-threads.ts";
import { discordRunThreadUrl } from "../src/discord-run-threads.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import type { Finding } from "../src/domain.ts";
import type { safeRequest } from "../src/network.ts";

test(
  "finding delivery recovers each Discord effect without duplicate posts",
  { skip: !process.env.LUX_TEST_DATABASE_URL, timeout: 30000 },
  async () => {
    const admin = new Pool({
      connectionString: process.env.LUX_TEST_DATABASE_URL,
    });
    const schema = "finding_thread_" + randomUUID().replaceAll("-", "");
    await admin.query("CREATE SCHEMA " + schema);
    const isolated = new URL(process.env.LUX_TEST_DATABASE_URL!);
    isolated.searchParams.set("options", "-c search_path=" + schema);
    process.env.DATABASE_URL = isolated.toString();
    process.env.APP_ORIGIN = "https://luxagent.dev";
    process.env.LUX_ENCRYPTION_KEY = randomBytes(32).toString("base64");
    process.env.DISCORD_BOT_TOKEN = "test-bot-token";
    process.env.DISCORD_APPLICATION_ID = "123456789012345678";
    const pool = database();
    const migrations = new URL("../migrations/", import.meta.url);
    for (const file of (await readdir(migrations))
      .filter((f) => f.endsWith(".sql"))
      .sort())
      await pool.query(await readFile(new URL(file, migrations), "utf8"));
    const owner = "finding-thread-" + randomUUID();
    const store = new PostgresStore(owner);
    const channel = "333333333333333333",
      guild = "444444444444444444";
    try {
      await saveConnectedWebhook(
        store,
        "discord",
        "https://discord.com/api/webhooks/123456789012345678/secret",
        {
          channelName: "Test channel",
          workspaceName: "Test server",
          channelId: channel,
          guildId: guild,
          connectedUserId: "222222222222222222",
          mentionMe: true,
        },
      );
      const webhook = (
        await store.query("SELECT id FROM lux_webhooks WHERE owner=$1", [owner])
      ).rows[0];
      const project = await store.insert(
        "project",
        projectSchema.parse({ origin: "https://docs.stripe.com" }),
      );
      const agent = await store.insert(
        "agent",
        agentSchema.parse({
          projectId: project.id,
          mode: "vanilla",
          notificationEvents: ["finding.suspected"],
        }),
      );
      const run = await store.insert("run", {
        agentId: agent.id,
        state: "completed",
        snapshot: { project, agent },
        actions: 1,
        phase: "explore",
        deadline: Date.now() + 60000,
        verifierSessionIds: [],
        cleanPasses: 0,
        discoveryVersion: 0,
      });
      const finding = {
        id: randomUUID(),
        runId: run.id,
        projectId: project.id,
        title: "Tax links open the wrong field",
        status: "suspected",
        severity: "medium",
        surface: project.origin,
        impact: "Developers read the wrong reference.",
        expected: "Tax field",
        actual: "Error field",
        steps: "1. Open the guide. 2. Follow automatic_tax.",
        suggestedFix:
          "Point the link to https://docs.stripe.com/api/invoices/object#invoice_object-automatic_tax.",
        evidenceIds: [randomUUID()],
        createdAt: new Date().toISOString(),
      } as Finding;
      await store.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'finding',$2,$3)",
        [owner, finding.id, JSON.stringify(finding)],
      );
      const screenshotId = finding.evidenceIds[0]!;
      const foreignId = randomUUID();
      finding.evidenceIds.unshift(foreignId);
      const pixel =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X1a8AAAAASUVORK5CYII=";
      for (const [id, runId, data] of [
        [foreignId, randomUUID(), "foreign"],
        [screenshotId, run.id, pixel],
      ])
        await store.query(
          "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'evidence',$2,$3)",
          [
            owner,
            id,
            JSON.stringify({
              id,
              runId,
              phase: "explore",
              kind: "browser",
              observation: { screenshot: { mediaType: "image/png", data } },
            }),
          ],
        );
      await store.query(
        "UPDATE lux_records SET data=$3 WHERE owner=$1 AND kind='finding' AND id=$2",
        [owner, finding.id, JSON.stringify(finding)],
      );
      const messages = new Map<string, any[]>();
      const threads = new Set<string>();
      let counter = 1n;
      const lost = new Set(["summary", "thread", "detail"]);
      const response = (status: number, value: unknown = {}) => ({
        status,
        headers: {},
        cookies: [],
        bytes: Buffer.from(JSON.stringify(value)),
      });
      const send: typeof safeRequest = async (target, options) => {
        assert.equal(options.headers?.authorization, "Bot test-bot-token");
        const path = new URL(target).pathname;
        const start = path.match(
          /\/channels\/(\d+)\/messages\/(\d+)\/threads$/,
        );
        if (start) {
          threads.add(start[2]!);
          if (lost.delete("thread"))
            throw new Error("Thread accepted, response lost");
          return response(201, { id: start[2] });
        }
        const check = path.match(/\/channels\/(\d+)$/);
        if (check) return response(threads.has(check[1]!) ? 200 : 404);
        const match = path.match(/\/channels\/(\d+)\/messages(?:\/(\d+))?$/);
        assert(match, target);
        const id = match[1]!;
        const rows = messages.get(id) || [];
        if (options.method === "POST") {
          const multipart = String(
            options.headers?.["content-type"],
          ).startsWith("multipart/");
          const form = multipart
            ? await new Request(target, {
                method: "POST",
                headers: { "content-type": options.headers!["content-type"]! },
                body: Uint8Array.from(options.body as Buffer),
              }).formData()
            : null;
          const payload = JSON.parse(
            form ? String(form.get("payload_json")) : String(options.body),
          );
          for (const component of payload.components ?? [])
            if (component.id !== undefined)
              assert(
                Number.isInteger(component.id) &&
                  component.id > 0 &&
                  component.id <= 2147483647,
                "Discord requires positive int32 component identifiers",
              );
          if (form) {
            const file = form.get("files[0]") as File;
            assert.equal(
              Buffer.from(await file.arrayBuffer()).toString("base64"),
              pixel,
            );
            assert.equal(file.name, "evidence.png");
          }

          const stage = id === channel ? "summary" : "detail";
          const message = {
            ...payload,
            id: String((BigInt(Date.now() - 1420070400000) << 22n) + counter++),
            author: { id: process.env.DISCORD_APPLICATION_ID },
          };
          rows.unshift(message);
          messages.set(id, rows);
          if (lost.delete(stage))
            throw new Error(stage + " accepted, response lost");
          return response(200, message);
        }
        assert.equal(options.method, "GET");
        return response(200, rows);
      };
      for (let attempt = 0; attempt < 3; attempt++)
        await assert.rejects(
          deliverDiscordFinding(
            store,
            webhook.id,
            finding,
            run,
            {
              channelId: channel,
              guildId: guild,
              mentionId: "222222222222222222",
            },
            send,
          ),
          /response lost/,
        );
      const result = await deliverDiscordFinding(
        store,
        webhook.id,
        finding,
        run,
        { channelId: channel, guildId: guild, mentionId: "222222222222222222" },
        send,
      );
      assert.equal(messages.get(channel)?.length, 1);
      assert.equal(messages.get(result.threadId)?.length, 1);
      const summary = JSON.stringify(messages.get(channel)![0]);
      const detail = JSON.stringify(messages.get(result.threadId)![0]);
      assert(!summary.includes("Verify fix"));
      assert(!detail.includes("<@222222222222222222>"));
      assert(detail.includes("Reproduce"));
      assert(detail.includes("lux:verify-fix:" + finding.id));
      assert.equal(
        await discordRunThreadUrl(store, run.id, finding.id),
        result.url,
      );
      assert.equal(
        await discordRunThreadUrl(
          new PostgresStore("another-owner"),
          run.id,
          finding.id,
        ),
        null,
      );
      await queueReportedFinding(store, finding);
      assert.equal(
        await deliverPendingWebhooks(1, Date.now() + 20000, send),
        1,
      );
      assert.equal(messages.get(channel)?.length, 1);
      assert.equal(messages.get(result.threadId)?.length, 1);
      await mkdir("test-results/queue", { recursive: true });
      await writeFile(
        "test-results/queue/discord-findings.json",
        JSON.stringify(
          {
            passed: true,
            rootPosts: 1,
            detailPosts: 1,
            lostResponsesRecovered: 3,
            webhookUsesSameDelivery: true,
            result,
            messages: [...messages],
          },
          null,
          2,
        ),
      );
    } finally {
      await pool.query("DELETE FROM lux_webhooks WHERE owner=$1", [owner]);
      await pool.query("DELETE FROM lux_records WHERE owner=$1", [owner]);
      await pool.end();
      await admin.query("DROP SCHEMA " + schema + " CASCADE");
      await admin.end();
    }
  },
);
