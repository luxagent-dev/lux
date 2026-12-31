import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { S3Client } from "@aws-sdk/client-s3";
import { writeProviderKey } from "../src/provider-key-storage.ts";
import { monthlyCommittedCents } from "../src/platform-limits.ts";
import { enterpriseFixture } from "./enterprise-fixture.ts";
import { clerkAccountReply } from "./clerk-accounts.ts";
import { executeChatCommand } from "../src/chat-commands.ts";
import { normalizeSlackCommand } from "../src/advanced-command.ts";
import { saveConnectedWebhook } from "../src/outgoing-webhook.ts";
import { PostgresStore } from "../src/postgres.ts";
import { DEFAULT_TEST } from "../src/test-defaults.ts";
import { UserError } from "../src/user-error.ts";

test(
  "chat launches commit a budget only for the intended target",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    t.mock.method(S3Client.prototype, "send", async () => ({}));
    const app = await enterpriseFixture("chat_launch");
    t.after(app.close);
    Object.assign(process.env, {
      LUX_RUNTIME: "hosted",
      CLERK_SECRET_KEY: "synthetic",
      CLERK_WEBHOOK_SIGNING_SECRET: "synthetic",
      NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "synthetic",
      LUX_HOSTED_ANTHROPIC_API_KEY: "sk-ant-offline-test",
    });
    t.mock.method(globalThis, "fetch", (async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      const account = clerkAccountReply(url);
      if (account) return account;
      assert.equal(request.method, "GET");
      assert.equal(url.hostname, "api.anthropic.com");
      if (url.pathname === "/v1/sessions")
        return Response.json({ data: [], has_more: false });
      assert.match(url.pathname, /^\/v1\/models\//);
      return Response.json({ id: url.pathname.split("/").at(-1) });
    }) as typeof fetch);

    const cases: [string, string?][] = [
      ["launch 1.5"],
      ["launch https://1.5"],
      ["launch 1.5.2"],
      ["launch 2026.12.31"],
      ["launch v2.0"],
      ["launch index.ts"],
      ["launch readme.md"],
      ["launch https://readme.md", "https://readme.md"],
      ["launch github.com"],
      ["launch github.com/acme"],
      ["launch https://github.com/acme"],
      ["launch http://github.com./acme"],
      ["launch github.com/acme/shop", "https://github.com/acme/shop"],
      ["launch acme/shop", "https://github.com/acme/shop"],
      [
        "launch https://github.com/owner/repository",
        "https://github.com/owner/repository",
      ],
      ["launch person@example.com"],
      ["launch shop.example."],
      ["launch github.com/acme/shop."],
      ["launch shop.example", "https://shop.example"],
      ["launch shop.example:8443"],
      ["launch https://shop.example:8443", "https://shop.example:8443"],
      ["launch localhost:3000"],
      ["launch localhost"],
      ["launch http://localhost:3000"],
      ["launch 127.0.0.1"],
      ["launch 127.0.0.1:3000"],
      ["launch http://127.0.0.1:3000"],
      ["launch 10.0.0.5"],
      ["launch 8.8.8.8", "https://8.8.8.8"],
      ["launch http://10.0.0.5:8080"],
      ["launch https://172.16.0.1"],
      ["launch https://192.168.1.10"],
      ["launch http://169.254.1.1"],
      ["launch https://8.8.8.8:8443", "https://8.8.8.8:8443"],
      ["launch https://[2001:db8::1]"],
      ["launch staging:3000"],
      ["launch intranet"],
      ["launch http://staging:3000"],
      ["launch http://intranet"],
      ["launch https://shop.example/items?ids=1,2"],
      ["launch https://shop.example/login?next=https://shop.example/cart"],
      ["launch https://shop.example/items;v=2", "https://shop.example"],
      ["launch https://shop.example/items/1,2", "https://shop.example"],
      [
        "launch https://shop.example/docs/http://example.org",
        "https://shop.example",
      ],
      ["launch one.example two.example"],
      ["launch https://one.example,https://two.example"],
      ["launch https://one.example/a;https://two.example"],
      ["launch https://one.example/https://two.example"],
      ["launch one.example,two.example"],
      ["run release.qa", "https://saved.example"],
      ["launch <http://readme.md|readme.md>"],
      ["launch <http://readme.md/|readme.md>"],
      ["launch <http://1.5|1.5>"],
      ["launch <http://github.com/acme|github.com/acme>"],
      ["launch <http://localhost:3000|localhost:3000>"],
      ["launch <https://readme.md|https://readme.md>", "https://readme.md"],
      ["launch <http://readme.md>", "http://readme.md"],
      [
        "launch <http://github.com/acme/shop|github.com/acme/shop>",
        "https://github.com/acme/shop",
      ],
      ["launch <https://docs.stripe.com|Stripe>", "https://docs.stripe.com"],
      ["run <http://release.qa|release.qa>"],
      [
        "launch <http://staging.shop.example:8080|staging.shop.example:8080>",
        "http://staging.shop.example:8080",
      ],
      ["launch <http://shop.example/|shop.example>", "http://shop.example"],
      ["launch <http://readme.md:8080|readme.md:8080>"],
      ["launch <http://1.0.0.5|1.5>"],
    ];
    await app.pool.query(
      "INSERT INTO lux_platform_limits(owner,concurrent_runs) VALUES('__platform__',$1)",
      [cases.length],
    );
    for (const [i, [text, origin]] of cases.entries()) {
      // A different account each time keeps capacity and duplicate starts
      // from masking an unintended launch.
      const owner = `clerk:user_${randomUUID()}`;
      const store = new PostgresStore(owner);
      const input = {
        kind: "slack" as const,
        userId: "U12345678",
        workspaceId: "T123",
        channelId: `C123${i}`,
      };
      await saveConnectedWebhook(
        store,
        input.kind,
        "https://hooks.slack.com/services/T123/B123/secret",
        {
          channelName: "bugs",
          workspaceName: "Team",
          connectedUserId: input.userId,
          channelId: input.channelId,
          teamId: input.workspaceId,
          botToken: "xoxb-test",
          mentionMe: false,
        },
      );
      await store.query(
        "UPDATE lux_webhooks SET slack_mentions_enabled=true WHERE owner=$1",
        [owner],
      );
      await store.query(
        "INSERT INTO lux_prepaid_accounts(owner,stripe_customer_id,metronome_customer_id,metronome_contract_id,available_usd_micros) VALUES($1,$2,$3,$4,10000000)",
        [owner, `cus_${randomUUID()}`, randomUUID(), randomUUID()],
      );
      const command = (text: string) =>
        executeChatCommand({
          ...input,
          text: normalizeSlackCommand(text),
          messageId: randomUUID(),
        });
      await store.transaction(() =>
        writeProviderKey(store, "anthropic", "default", "sk-ant-synthetic"),
      );
      if (text.startsWith("run "))
        await command(
          "create https://saved.example | release.qa | Check the shop.",
        );
      if (origin) assert.ok((await command(text)).runId, text);
      else await assert.rejects(command(text), UserError, text);
      const runs = await store.list("run");
      assert.deepEqual(
        runs.map((run) => run.snapshot.project.origin),
        origin ? [origin] : [],
        text,
      );
      if (origin)
        assert.equal(runs[0]!.snapshot.project.allowLocal, false, text);
      // Launch uses a saved key. Its budget counts against the monthly
      // allowance, even though the prepaid balance stays untouched.
      assert.equal(
        await monthlyCommittedCents(store, owner),
        origin ? DEFAULT_TEST.maxCostCents : 0,
        text,
      );
      const holds = await store.query(
        "SELECT reserved_usd_micros FROM lux_prepaid_reservations WHERE owner=$1",
        [owner],
      );
      assert.equal(holds.rowCount, 0, text);
    }
  },
);
