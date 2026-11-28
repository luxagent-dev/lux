import { nativeBrowserToken } from "../src/native-browser-access.ts";
import assert from "node:assert/strict";
import { randomBytes, randomUUID, createHmac } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import type { Pool } from "pg";
import { PostgresStore } from "../src/postgres.ts";
import { projectSchema, agentSchema } from "../src/domain.ts";
import { Runner } from "../src/runner.ts";
import { AgentsAPI } from "../src/provider.ts";
import { seal } from "../src/secrets.ts";
import { reconcileVanillaRun } from "../src/vanilla.ts";
import { eraseDeletedAccountKey } from "../src/account-openai.ts";

export async function verifyDeletionWebhook(
  pool: Pool,
  origin: string,
  token: (sub: string) => string,
) {
  const receipts = [];
  for (const state of [
    "queued",
    "creating",
    "running",
    "paused",
    "stopping",
  ] as const) {
    const user = `user_deleted_${randomUUID()}`,
      owner = `clerk:${user}`,
      store = new PostgresStore(owner, pool);
    const project = await store.insert(
      "project",
      projectSchema.parse({ origin: "https://target.example.test" }),
    );
    const agent = await store.insert(
      "agent",
      agentSchema.parse({
        projectId: project.id,
        mode: "vanilla",
        maxMinutes: 1,
      }),
    );
    await store.query(
      "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
      [owner, seal("sk-test-deletion", `${owner}:openai`)],
    );
    const run = await new Runner(store).startRun(agent.id);
    const session = `deletion_${randomUUID()}`,
      attempt = randomUUID();
    if (state === "paused") {
      await store.update("run", run.id, { state: "running" });
      await store.update("run", run.id, { state: "pausing" });
    }
    if (state !== "queued")
      await store.update("run", run.id, {
        state: state === "creating" ? "queued" : state,
        sessionAttempt: attempt,
        ...(state === "creating"
          ? { sessionCreating: true }
          : { sessionId: session, explorerSessionId: session }),
      });
    if (!["queued", "creating"].includes(state))
      await store.query(
        "INSERT INTO lux_sessions(session_id,run_id,owner,attempt_id) VALUES($1,$2,$3,$4)",
        [session, run.id, owner, attempt],
      );
    await store.query(
      "INSERT INTO lux_secrets(owner,project_id,name,value) VALUES($1,$2,'login',$3)",
      [
        owner,
        project.id,
        seal(
          JSON.stringify({
            username: "test@example.test",
            password: randomBytes(16).toString("hex"),
          }),
          `${owner}:${project.id}:login`,
        ),
      ],
    );
    const publish = async () => {
      const body = JSON.stringify({ type: "user.deleted", data: { id: user } }),
        id = randomUUID(),
        timestamp = String(Math.floor(Date.now() / 1000));
      const signature = createHmac("sha256", Buffer.alloc(32, 3))
        .update(`${id}.${timestamp}.${body}`)
        .digest("base64");
      const response = await fetch(`${origin}/api/clerk-webhook`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "svix-id": id,
          "svix-timestamp": timestamp,
          "svix-signature": `v1,${signature}`,
        },
        body,
      });
      assert.equal(response.status, 200);
    };
    const browserToken =
      state === "queued"
        ? undefined
        : nativeBrowserToken(owner, await store.get("run", run.id));
    await publish();
    assert.equal((await store.get("run", run.id)).state, "stopping");
    const stale = await fetch(`${origin}/api/state`, {
      headers: {
        cookie: `__session=${token(user)}; __client_uat=${Math.floor(Date.now() / 1000)}`,
        origin,
      },
    });
    assert.equal(stale.status, 403);
    let removed = 0;
    const api = new AgentsAPI("sk-test-deletion");
    Object.defineProperties(api, {
      findAttempt: {
        value: async () => ({ id: session, status: "idle", usage: null }),
      },
      retrieve: {
        value: async () => ({ id: session, status: "idle", usage: null }),
      },
      latestTurn: { value: async () => null },
      delete: {
        value: async () => {
          removed++;
        },
      },
    });
    Object.defineProperty(api.client.beta.agents.sessions.traces, "list", {
      value: async () => ({ data: [], has_more: false }),
    });
    await reconcileVanillaRun(store, run.id, api);
    assert.equal((await store.get("run", run.id)).state, "stopped");
    assert.equal(removed, state === "queued" ? 0 : 1);
    await eraseDeletedAccountKey(store);
    await publish();
    await eraseDeletedAccountKey(store);
    assert.equal(
      (
        await store.query("SELECT value FROM lux_openai_keys WHERE owner=$1", [
          owner,
        ])
      ).rows[0].value,
      null,
    );
    assert.equal(
      (await store.query("SELECT 1 FROM lux_secrets WHERE owner=$1", [owner]))
        .rowCount,
      0,
    );
    if (browserToken) {
      const revoked = await fetch(`${origin}/api/worker/native-browser`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${browserToken}`,
        },
        body: JSON.stringify({
          runId: run.id,
          requestId: randomUUID(),
          method: "get",
          args: ["run", run.id],
        }),
      });
      assert.equal(revoked.status, 401);
    }
    receipts.push({
      state,
      runId: run.id,
      staleSessionDenied: true,
      sessionDeleted: removed,
      credentialsErased: true,
    });
  }
  await mkdir("test-results/readiness-f04-purge", { recursive: true });
  await writeFile(
    "test-results/readiness-f04-purge/webhook.json",
    JSON.stringify(
      {
        passed: true,
        transport:
          "Real Next HTTP Clerk webhook and JWT verification; synthetic provider acknowledgements",
        receipts,
      },
      null,
      2,
    ),
  );
}
