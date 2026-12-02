// Failures: unchanged watches fetch full reports; changed/final state is missed;
// live cost estimates never refresh; restart forgets the revision; manual edits
// leave stale controls; failed reads/delivery advance the cache and suppress retry.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pollDiscordWatch } from "../src/discord-bot.ts";
import { DiscordStore } from "../src/discord-store.ts";
import { LuxDiscordAPI } from "../src/discord-commands.ts";
import type { RunReport } from "../src/discord-commands.ts";
import { projectSchema, agentSchema } from "../src/domain.ts";

test("Discord watches skip unchanged reports and preserve recovery", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lux-watch-polling-"));
  const databasePath = join(directory, "discord.sqlite");
  let store = new DiscordStore(databasePath, "polling-test");
  const project = {
    ...projectSchema.parse({ origin: "https://example.test" }),
    id: "project",
    createdAt: new Date().toISOString(),
  };
  const agent = {
    ...agentSchema.parse({
      projectId: project.id,
      name: "Checkout",
      task: "Check checkout",
    }),
    id: "agent",
    createdAt: new Date().toISOString(),
  };
  const report: RunReport = {
    run: {
      id: "run",
      agentId: agent.id,
      state: "running",
      actions: 3,
      phase: "explore",
      deadline: Date.now() + 600000,
      createdAt: new Date().toISOString(),
      snapshot: { project, agent },
      verifierSessionIds: [],
    } as RunReport["run"],
    findings: [],
    coverage: [],
    resources: [],
    worker: null,
  };
  let revision: unknown = "one",
    fullReads = 0,
    revisionReads = 0,
    edits = 0;
  let failRead = false,
    failEdit = false;
  const server = createServer((request, response) => {
    response.setHeader("Content-Type", "application/json");
    if (request.url?.endsWith("/revision")) {
      revisionReads++;
      response.end(JSON.stringify({ revision, state: report.run.state }));
    } else {
      fullReads++;
      response
        .writeHead(failRead ? 503 : 200)
        .end(
          JSON.stringify(
            failRead ? { error: "temporary read failure" } : report,
          ),
        );
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert(address && typeof address !== "string");
  const api = new LuxDiscordAPI(
    `http://127.0.0.1:${address.port}`,
    "lux_" + "a".repeat(43),
  );
  const delivery = {
    async edit() {
      edits++;
      if (failEdit) throw Error("temporary delivery failure");
    },
    async send(): Promise<string> {
      throw Error("The original message must be reused");
    },
  };
  const now = Date.now();
  const tick = (offset: number) =>
    pollDiscordWatch(
      store,
      store.watches()[0]!,
      api,
      "https://lux.test",
      delivery,
      now + offset,
    );
  try {
    store.add("watch", "start run");
    store.finish("watch", "{}", "run");
    store.reply("watch", "message");
    store.delivered("watch");
    await tick(0);
    await tick(10000);
    assert.equal(fullReads, 1, "unchanged revision avoids another full report");
    assert.equal(edits, 1);
    revision = "two";
    report.run.state = "paused";
    failEdit = true;
    await assert.rejects(tick(20000), /temporary delivery failure/);
    assert.equal(store.watches()[0]!.report_revision, "one");
    failEdit = false;
    await tick(21000);
    await tick(30000);
    assert.equal(
      fullReads,
      3,
      "delivery retry fetches the changed report again",
    );
    store.close();
    store = new DiscordStore(databasePath, "polling-test");
    await tick(40000);
    assert.equal(fullReads, 3, "restart retains the successful revision");
    await tick(82000);
    assert.equal(
      fullReads,
      4,
      "time-based costs refresh at least once a minute",
    );
    store.refreshProgress("message");
    await tick(83000);
    assert.equal(fullReads, 5, "manual refresh invalidates the cached report");
    revision = "three";
    report.run.actions = 5;
    failRead = true;
    await assert.rejects(tick(84000), /temporary read failure/);
    assert.equal(store.watches()[0]!.report_revision, "two");
    failRead = false;
    await tick(85000);
    assert.equal(fullReads, 7);
    revision = 123;
    await assert.rejects(tick(86000), /revision/i);
    assert.equal(
      fullReads,
      7,
      "invalid revisions never load or cache a report",
    );
    revision = "four";
    report.run.state = "completed";
    await tick(87000);
    assert.equal(store.watches().length, 0, "final report ends the watch");
    await mkdir("test-results", { recursive: true });
    await writeFile(
      "test-results/discord-watch-polling.json",
      JSON.stringify({
        command: "node --test test/discord-watch-polling.test.ts",
        revisionReads,
        fullReads,
        edits,
        restartPreservedRevision: true,
        finalWatchRemoved: true,
      }) + "\n",
    );
  } finally {
    store.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});
