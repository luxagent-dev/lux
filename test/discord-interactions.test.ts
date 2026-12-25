// Discord sends every /lux command, button and form to one HTTP endpoint.
// Ways this could fail, written before the code:
// 1. An unsigned, altered or replayed request is answered.
// 2. Discord's endpoint check (PING) gets no PONG, so the URL cannot be saved.
// 3. A person or channel without a Lux connection reaches an account.
// 4. Slow work holds the response past Discord's three-second limit.
// 5. Two presses of one Start button start two paid runs.
// 6. A saved run search cannot find its query on the next page.
// 7. A credential typed into Discord is sent to Lux.
// 8. An answer goes to the wrong readers.
// 9. A saved change is reported as an action that did not finish.
// Real PostgreSQL; the Discord API and provider model lookups are offline.
import test from "node:test";
import assert from "node:assert/strict";
import {
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
} from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { saveConnectedWebhook } from "../src/outgoing-webhook.ts";
import { saveOpenAIKey } from "../src/account-openai.ts";
import { hostedAPI } from "../src/hosted-api.ts";
import { agentForm, formVersion } from "../src/discord-forms.ts";
import {
  answerDiscordInteraction,
  verifyDiscordInteraction,
} from "../src/discord-interactions.ts";

const application = "900000000000000001";
const guild = "222222222222222222";
const channel = "333333333333333333";
const person = "111111111111111111";
const snowflake = (offset = 0) =>
  String(((BigInt(Date.now()) - 1420070400000n) << 22n) + BigInt(offset));

test(
  "Discord interactions answer in time, act as the linked account and start once",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const source = process.env.LUX_TEST_DATABASE_URL!;
    assert.match(new URL(source).pathname, /^\/lux_test_/);
    const admin = new Pool({ connectionString: source });
    const schema = `interactions_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE SCHEMA ${schema}`);
    const url = new URL(source);
    url.searchParams.set("options", `-c search_path=${schema}`);
    const keys = generateKeyPairSync("ed25519");
    const values = {
      DATABASE_URL: url.toString(),
      APP_ORIGIN: "https://lux.example",
      LUX_HOSTED_ANTHROPIC_API_KEY: "",
      LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
      LUX_CSRF_SECRET: "test",
      NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "test",
      CLERK_SECRET_KEY: "test",
      CLERK_WEBHOOK_SIGNING_SECRET: "test",
      CRON_SECRET: "test",
      S3_BUCKET: "test",
      AWS_REGION: "us-east-1",
      DISCORD_APPLICATION_ID: application,
      DISCORD_PUBLIC_KEY: keys.publicKey
        .export({ format: "der", type: "spki" })
        .subarray(12)
        .toString("hex"),
      DISCORD_BOT_TOKEN: "test-bot-token",
    };
    const previous = new Map(
      Object.keys(values).map((key) => [key, process.env[key]]),
    );
    Object.assign(process.env, values);
    const discord: { method: string; path: string; body: any }[] = [];
    t.mock.method(
      globalThis,
      "fetch",
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const request = new Request(input, init);
        const target = new URL(request.url);
        if (target.hostname === "discord.com") {
          assert.match(
            target.pathname,
            new RegExp(`^/api/v10/webhooks/${application}/token-`),
            "Lux answers only through the interaction webhook.",
          );
          discord.push({
            method: request.method,
            path: target.pathname,
            body: await request.json(),
          });
          return Response.json({ id: "1" });
        }
        assert.equal(target.hostname, "api.openai.com");
        assert.equal(request.method, "GET", "No paid model session starts.");
        return Response.json({ id: "gpt-6.2-sol", object: "model" });
      },
    );
    const pool = database();
    const receipt: Record<string, unknown> = {};
    try {
      await migrate(pool);
      const owner = `clerk:${randomUUID()}`;
      const store = new PostgresStore(owner);
      await saveOpenAIKey(store, { apiKey: "sk-offline-test-key" });
      await saveConnectedWebhook(
        store,
        "discord",
        "https://discord.com/api/webhooks/444444444444444444/test-token",
        {
          channelName: "bugs",
          workspaceName: "Team",
          connectedUserId: person,
          channelId: channel,
          guildId: guild,
          mentionMe: false,
        },
      );
      const created = await hostedAPI(
        new Request("https://lux.example/api/v1/setup", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            project: { origin: "https://example.test" },
            agent: {
              name: "Dailyo",
              task: "Find reproducible bugs.",
              maxCostCents: 100,
            },
          }),
        }),
        owner,
        { id: "test", owner, scopes: ["read", "write", "run"] },
        store,
      );
      assert.equal(created.status, 201, await created.clone().text());
      const agentId = (await created.json()).agent.id as string;

      let sequence = 0;
      const interaction = (body: Record<string, unknown>) => ({
        id: snowflake(++sequence),
        application_id: application,
        token: `token-${sequence}`,
        guild_id: guild,
        channel_id: channel,
        channel: { id: channel, type: 0 },
        member: { user: { id: person } },
        ...body,
      });
      const signed = (
        body: unknown,
        options: { tamper?: boolean; seconds?: number } = {},
      ) => {
        const text = JSON.stringify(body);
        const timestamp = String(
          options.seconds ?? Math.floor(Date.now() / 1000),
        );
        return new Request(
          "https://lux.example/api/integrations/discord/interactions",
          {
            method: "POST",
            headers: {
              "x-signature-ed25519": sign(
                null,
                Buffer.from(timestamp + text),
                keys.privateKey,
              ).toString("hex"),
              "x-signature-timestamp": timestamp,
            },
            body: options.tamper ? text.replace(person, channel) : text,
          },
        );
      };
      const send = async (body: unknown) => {
        const work: Promise<void>[] = [];
        const started = Date.now();
        const response = (await answerDiscordInteraction(
          await verifyDiscordInteraction(signed(body)),
          (task) => work.push(task()),
        )) as any;
        const elapsed = Date.now() - started;
        const before = discord.length;
        await Promise.all(work);
        return { response, elapsed, followUps: discord.slice(before) };
      };
      const slash = (name: string, options: unknown[] = []) =>
        interaction({
          type: 2,
          data: { name: "lux", options: [{ type: 1, name, options }] },
        });

      // 1-2. Only signed, current requests are read. PING answers PONG.
      const ping = { ...interaction({ type: 1 }) };
      assert.deepEqual(
        await answerDiscordInteraction(
          await verifyDiscordInteraction(signed(ping)),
          () => assert.fail("PING does no work."),
        ),
        { type: 1 },
      );
      await assert.rejects(
        verifyDiscordInteraction(signed(ping, { tamper: true })),
        /invalid/,
      );
      await assert.rejects(
        verifyDiscordInteraction(
          signed(ping, { seconds: Math.floor(Date.now() / 1000) - 301 }),
        ),
        /expired/,
      );

      // 3. Another person in the connected channel reaches no account.
      const stranger = await send({
        ...slash("home"),
        member: { user: { id: "555555555555555555" } },
      });
      assert.deepEqual(stranger.response, { type: 5, data: { flags: 64 } });
      assert.match(
        stranger.followUps[0]!.body.content,
        /Connect this channel to your Lux account first/,
      );

      // 4. The linked person gets a deferred answer, then their agent preview.
      const preview = await send(
        slash("command", [{ name: "text", type: 3, value: "test Dailyo" }]),
      );
      assert.deepEqual(preview.response, { type: 5, data: { flags: 64 } });
      assert(preview.elapsed < 1000, "The deferral does not wait for Lux.");
      const previewCard = JSON.stringify(preview.followUps[0]!.body);
      assert.equal(preview.followUps[0]!.method, "PATCH");
      const start = new RegExp(
        `lux:chat-start:(\\d+):${agentId}:[a-f0-9]{12}`,
      ).exec(previewCard)?.[0];
      assert(start, previewCard);

      // 5. Two presses of one Start button start one run.
      const press = () =>
        send(
          interaction({
            type: 3,
            message: { id: snowflake(500), author: { id: application } },
            data: { custom_id: start, component_type: 2 },
          }),
        );
      const [first, second] = await Promise.all([press(), press()]);
      assert.deepEqual(first.response, { type: 6 });
      for (const pressed of [first, second])
        assert.match(
          JSON.stringify(pressed.followUps[0]!.body),
          /Run (queued|already started)/,
        );
      const runs = await store.list("run");
      assert.equal(runs.length, 1);
      assert.equal(runs[0]!.source, "discord");

      // 6. A saved run search keeps its query for the next page.
      const search = await send(
        interaction({
          type: 5,
          data: {
            custom_id: "lux:form-find-runs",
            components: [
              {
                type: 18,
                component: { type: 4, custom_id: "query", value: "Dailyo" },
              },
              {
                type: 18,
                component: { type: 4, custom_id: "date", value: "" },
              },
              {
                type: 18,
                component: { type: 4, custom_id: "timeZone", value: "UTC" },
              },
            ],
          },
        }),
      );
      assert.deepEqual(search.response, { type: 5, data: {} });
      const saved = await pool.query(
        "SELECT id,content FROM lux_discord_commands",
      );
      assert.equal(saved.rowCount, 1);
      assert.match(saved.rows[0].content, /^runs-search /);
      const next = await send(
        interaction({
          type: 3,
          message: { id: snowflake(600), author: { id: application } },
          data: {
            custom_id: `lux:runs-query:${saved.rows[0].id}:0`,
            component_type: 2,
          },
        }),
      );
      assert.deepEqual(next.response, { type: 6 });
      assert.doesNotMatch(JSON.stringify(next.followUps), /expired/);
      assert.match(JSON.stringify(next.followUps[0]!.body), /Dailyo/);

      // 7. Credentials typed into Discord are refused without a request.
      const before = discord.length;
      const secret = await answerDiscordInteraction(
        await verifyDiscordInteraction(
          signed(
            slash("command", [
              { name: "text", type: 3, value: "api PUT /x token=abc123" },
            ]),
          ),
        ),
        () => assert.fail("A credential must not start work."),
      );
      assert.match(JSON.stringify(secret), /Keep credentials in Lux settings/);
      assert.equal(discord.length, before);

      // 8. A refusal has a short answer and a private reason.
      const missing = randomUUID();
      const refused = await send(
        slash("status", [{ name: "run", type: 3, value: missing }]),
      );
      assert.deepEqual(refused.response, { type: 5, data: {} });
      assert.deepEqual(
        refused.followUps.map(({ method, body }) => [
          method,
          body.content,
          body.flags,
        ]),
        [
          ["PATCH", "Lux could not complete this action.", undefined],
          ["POST", refused.followUps[1]!.body.content, 64],
        ],
      );
      assert.match(refused.followUps[1]!.body.content, /not found/i);
      for (const value of [
        "limits",
        "keys",
        "api GET /account",
        `preflight ${agentId}`,
        'key "Dailyo" reset',
      ]) {
        const answer = await send(
          slash("command", [{ name: "text", type: 3, value }]),
        );
        assert.deepEqual(answer.response, { type: 5, data: { flags: 64 } });
        assert.equal(answer.followUps.length, 1, value);
        assert.equal(answer.followUps[0]!.method, "PATCH", value);
      }
      const menu = await send(
        interaction({
          type: 3,
          message: { id: snowflake(700), author: { id: application } },
          data: {
            custom_id: "lux:default-key:openai",
            component_type: 3,
            values: ["default"],
          },
        }),
      );
      assert.deepEqual(menu.response, { type: 5, data: { flags: 64 } });
      assert.equal(menu.followUps.length, 1);
      assert.equal(menu.followUps[0]!.method, "PATCH");

      // 9. A saved change shows the agent, with buttons Discord accepts.
      const showsAgent = (
        answer: Awaited<ReturnType<typeof send>>,
        name: string,
      ) => {
        assert.equal(answer.followUps.length, 1);
        const card = JSON.stringify(answer.followUps[0]!.body);
        assert(card.includes(name), card);
        assert.match(card, new RegExp(`lux:chat-start:\\d+:${agentId}:`));
      };
      showsAgent(
        await send(
          slash("command", [
            {
              name: "text",
              type: 3,
              value: `configure ${agentId} {"name":"Weekly"}`,
            },
          ]),
        ),
        "Weekly",
      );
      const agentNow = () => store.get("agent", agentId);
      assert.equal((await agentNow()).name, "Weekly");
      const field = (custom_id: string, value: string) => ({
        type: 18,
        component: { type: 4, custom_id, value },
      });
      showsAgent(
        await send(
          interaction({
            type: 5,
            data: {
              custom_id: agentForm("basics", await agentNow()).toJSON()
                .custom_id,
              components: [
                field("name", "Nightly"),
                field("role", "Tester"),
                field("task0", "Find reproducible bugs."),
                field("task1", ""),
                field("task2", ""),
              ],
            },
          }),
        ),
        "Nightly",
      );
      assert.equal((await agentNow()).name, "Nightly");
      const review = await send(
        slash("command", [
          {
            name: "text",
            type: 3,
            value: `save-form ${agentId} ${JSON.stringify({
              section: "timing",
              version: formVersion(await agentNow(), "timing"),
              index: 0,
              values: {
                cronExpression: "0 9 * * 1",
                scheduleTimeZone: "UTC",
                scheduleStartAt: null,
                scheduleEndAt: null,
                maxScheduledRuns: null,
              },
            })}`,
          },
        ]),
      );
      const enable = /lux:confirm-schedule:[^"]+/.exec(
        JSON.stringify(review.followUps[0]!.body),
      )?.[0];
      assert(enable, JSON.stringify(review.followUps));
      showsAgent(
        await send(
          interaction({
            type: 3,
            message: { id: snowflake(800), author: { id: application } },
            data: { custom_id: enable, component_type: 2 },
          }),
        ),
        "Nightly",
      );
      assert.equal((await agentNow()).cronExpression, "0 9 * * 1");

      Object.assign(receipt, {
        passed: true,
        signedRequestsOnly: true,
        strangerRefused: true,
        deferredWithinMs: preview.elapsed,
        runsFromTwoPresses: runs.length,
        savedSearchPaged: true,
        discordCalls: discord.map((call) => ({
          method: call.method,
          path: call.path.replace(/token-\d+/, "token"),
        })),
      });
    } finally {
      await pool.end().catch(() => undefined);
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
      for (const [key, value] of previous)
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      await mkdir("test-results/discord-interactions", { recursive: true });
      await writeFile(
        "test-results/discord-interactions/receipt.json",
        JSON.stringify(receipt, null, 2) + "\n",
      );
    }
  },
);
