// Failures: one slow channel holds up the run updates of every other channel;
// two updates go to one channel at once or out of order; an update is sent
// twice; one refused update stops the others or is lost; sending starts after
// the time is up.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { deliverDiscordRunThreads } from "../src/discord-run-threads.ts";
import type { safeRequest } from "../src/network.ts";
import { seal } from "../src/secrets.ts";
import { deliverSlackRunThreads } from "../src/slack-run-threads.ts";
import { pageFixture } from "./page-fixture.ts";
import { workTogether } from "./work-together.ts";

test("run updates of several channels go together", async (t) => {
  const f = await pageFixture();
  t.after(f.close);
  for (const [kind, deliver] of [
    ["slack", deliverSlackRunThreads],
    ["discord", deliverDiscordRunThreads],
  ] as const) {
    process.env.DISCORD_BOT_TOKEN = "synthetic";
    process.env.DISCORD_APPLICATION_ID = "300000000000000001";
    const quiet = t.mock.method(console, "warn", () => {});
    const table = `lux_${kind}_run_threads`;
    const open = new Map<string, number>();
    const sent: string[] = [];
    const sends = workTogether();
    let refuse = "";
    const send = (async (
      target: string,
      options: { body?: string | Buffer },
    ) => {
      // A thread's number ends like its channel's, so both count as one.
      const text = `${target} ${String(options.body ?? "")}`;
      const channel = /C0000000\d|[12]0{16}\d/
        .exec(text)![0]
        .replace(/^2/, "1");
      open.set(channel, (open.get(channel) ?? 0) + 1);
      assert.equal(open.get(channel), 1, "One channel goes one at a time.");
      await sends.work();
      open.delete(channel);
      if (channel === refuse) throw new Error("The channel is gone.");
      if (options.body) sent.push(channel);
      const value =
        kind === "slack"
          ? { ok: true, ts: `1.${sent.length}`, messages: [] }
          : options.body
            ? { id: channel.replace(/^1/, "2") }
            : [];
      // Discord has no thread for the message yet.
      const missing =
        kind === "discord" && !options.body && !target.includes("/messages");
      return {
        status: missing ? 404 : 200,
        headers: {},
        bytes: Buffer.from(JSON.stringify(value)),
        cookies: [],
      };
    }) as unknown as typeof safeRequest;
    const channel = async (number: number) => {
      const id = randomUUID();
      const slack = `C0000000${number}`,
        discord = `10000000000000000${number}`;
      await f.pool.query(
        `INSERT INTO lux_webhooks(id,owner,kind,target_box,slack_channel_id,slack_token_box,discord_channel_id)
         VALUES($1,$2,$3,'x',$4,$5,$6)`,
        [id, `clerk:threads_${randomUUID()}`, kind, slack, "pending", discord],
      );
      const owner = (
        await f.pool.query("SELECT owner FROM lux_webhooks WHERE id=$1", [id])
      ).rows[0].owner;
      await f.pool.query(
        "UPDATE lux_webhooks SET slack_token_box=$2 WHERE id=$1",
        [id, seal("xoxb-test", `${owner}:webhook:${id}:slack-token`)],
      );
      return { id, owner, name: kind === "slack" ? slack : discord };
    };
    const update = async (to: { id: string; owner: string }) => {
      const run = await f.save(
        "run",
        {
          state: "queued",
          verifierSessionIds: [],
          snapshot: { agent: { name: "Shop" }, project: { name: "Shop" } },
        },
        to.owner,
      );
      await f.pool.query(
        `INSERT INTO ${table}(run_id,owner,webhook_id,status,next_attempt_at)
         VALUES($1,$2,$3,'pending',clock_timestamp())`,
        [run, to.owner, to.id],
      );
    };
    const states = async () =>
      (
        await f.pool.query(
          `SELECT status,attempts FROM ${table} ORDER BY created_at`,
        )
      ).rows.map((row) => `${row.status} ${row.attempts}`);
    const channels = [
      await channel(1),
      await channel(2),
      await channel(3),
      await channel(4),
    ];
    for (const to of channels.slice(0, 3)) await update(to);
    sends.expect(3);
    assert.equal(await deliver(3, send), 3);
    assert.equal(sends.most, 3);
    assert.deepEqual(
      [...new Set(sent)].toSorted(),
      channels.slice(0, 3).map((to) => to.name),
    );
    assert.deepEqual(await states(), ["idle 1", "idle 1", "idle 1"]);
    assert.equal(await deliver(3, send), 0);

    // Two updates for one channel go in turn. A refused one is tried later.
    sent.length = 0;
    refuse = channels[1]!.name;
    for (const to of [channels[0]!, channels[0]!, channels[1]!])
      await update(to);
    assert.equal(await deliver(3, send), 2);
    assert.deepEqual((await states()).slice(3), [
      "idle 1",
      "idle 1",
      "pending 1",
    ]);
    assert.equal(open.size, 0);

    refuse = "";
    await update(channels[3]!);
    assert.equal(await deliver(3, send, Date.now() - 1), 0);
    assert.equal(await deliver(3, send), 1);

    // Two senders at once don't send the same update.
    for (const to of [channels[0]!, channels[2]!, channels[3]!])
      await update(to);
    const both = await Promise.all([deliver(3, send), deliver(3, send)]);
    assert.equal(both[0] + both[1], 3);
    assert.deepEqual((await states()).slice(-3), [
      "idle 1",
      "idle 1",
      "idle 1",
    ]);
    quiet.mock.restore();
  }
});
