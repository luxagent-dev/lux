import "./clerk-accounts.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { enterpriseFixture } from "./enterprise-fixture.ts";
import { callCustomerTool } from "../src/customer-mcp.ts";
import { accessLevels, scopes } from "../src/customer-permissions.ts";
import { writeProviderKey } from "../src/provider-key-storage.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { PostgresStore } from "../src/postgres.ts";
import { seal } from "../src/secrets.ts";

test(
  "administrators review and apply a workspace model in one transaction",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const f = await enterpriseFixture("model-payment-confirmation");
    t.after(() => f.close());
    // This fixture has no dispatcher or object storage.
    delete process.env.CRON_SECRET;
    process.env.LUX_HOSTED_ANTHROPIC_API_KEY = "offline-test";
    const admin = "user_admin";
    const owner = `workspace:${randomUUID()}`;
    await f.pool.query(
      "INSERT INTO lux_workspaces(owner,name,owner_actor) VALUES($1,'Shop',$2)",
      [owner, `clerk:${admin}`],
    );
    for (const role of ["admin", "operator", "billing", "viewer"])
      await f.pool.query(
        "INSERT INTO lux_workspace_members(id,owner,actor,role) VALUES(gen_random_uuid(),$1,$2,$3)",
        [owner, `clerk:user_${role}`, role],
      );
    const store = new PostgresStore(owner, f.pool);
    const project = await store.insert(
      "project",
      projectSchema.parse({ origin: "https://shop.example.test" }),
    );
    const create = (name: string, schedulePaymentMethod = "prepaid") =>
      store.insert(
        "agent",
        agentSchema.parse({
          name,
          projectId: project.id,
          model: "claude-sonnet-5-5",
          intervalMinutes: 60,
          schedulePaymentMethod,
        }),
      );
    const first = await create("Morning checkout");
    const second = await create("Evening checkout");
    const own = await create("Invoices", "customer_key");
    const archived = await create("Old checkout");
    await store.update("agent", archived.id, {
      archivedAt: new Date().toISOString(),
    });
    const path = "/account/launch-defaults";
    const body = { model: "gpt-6-luna", applyToExistingAgents: true };
    const patch = (user: string, confirmScheduleChanges?: string) =>
      f.call(user, path, "PATCH", { ...body, confirmScheduleChanges }, owner);
    const missing = await patch(admin);
    assert.equal(missing.status, 409);
    assert.match(missing.data.error, /needs an OpenAI key/);
    assert.equal(missing.data.schedules, undefined);
    await f.pool.query(
      "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
      [owner, seal("offline-test", `${owner}:openai`)],
    );
    const before = await store.list("agent");
    const review = await patch(admin);
    assert.equal(review.status, 409, JSON.stringify(review.data));
    assert.deepEqual(
      review.data.schedules.map((s: { id: string }) => s.id),
      [first.id, second.id],
    );
    for (const user of ["user_operator", "user_billing", "user_viewer"]) {
      for (const revision of [undefined, review.data.revision]) {
        const refused = await patch(user, revision);
        assert.equal(refused.status, 403);
        assert(!JSON.stringify(refused.data).includes(first.name));
        assert.equal(refused.data.schedules, undefined);
      }
    }
    assert.deepEqual(await store.list("agent"), before);
    const defaults = async () =>
      (await f.call(admin, path, "GET", undefined, owner)).data;
    assert.deepEqual(await defaults(), {});

    // A different default can have exactly the same display name and revision.
    const key = { provider: "openai", id: "shop" } as const;
    await store.transaction(() =>
      writeProviderKey(
        store,
        key.provider,
        key.id,
        "offline-second",
        "Default",
      ),
    );
    assert.equal(
      (await f.call(admin, "/account/provider-key-default", "PUT", key, owner))
        .status,
      200,
    );
    const changed = await patch(admin, review.data.revision);
    assert.equal(changed.status, 409);
    assert.deepEqual(changed.data.schedules, review.data.schedules);
    assert.notEqual(changed.data.revision, review.data.revision);
    assert.equal(
      (
        await f.call(
          admin,
          "/account/provider-keys",
          "PUT",
          { ...key, name: "Store account" },
          owner,
        )
      ).status,
      200,
    );
    const renamed = await patch(admin, changed.data.revision);
    assert.equal(renamed.status, 409);
    assert.equal(renamed.data.schedules[0].keyName, "Store account");
    assert.notEqual(renamed.data.revision, changed.data.revision);
    await store.transaction(() =>
      writeProviderKey(
        store,
        key.provider,
        key.id,
        "offline-replacement",
        "Store account",
      ),
    );
    const replaced = await patch(admin, renamed.data.revision);
    assert.equal(replaced.status, 409);
    assert.deepEqual(replaced.data.schedules, renamed.data.schedules);
    assert.notEqual(replaced.data.revision, renamed.data.revision);
    assert.deepEqual(await store.list("agent"), before);
    assert.deepEqual(await defaults(), {});

    const runTests = accessLevels(scopes).find((level) => level.id === "run")!;
    assert.equal(runTests.label, "Run tests");
    const denied = await f.call(admin, path, "PATCH", body, owner, {
      owner,
      actor: `clerk:${admin}`,
      role: "admin",
      id: "synthetic-run",
      scopes: runTests.scopes,
    });
    assert.equal(denied.status, 403);
    assert.equal(denied.data.schedules, undefined);
    for (const name of [first.name, second.name, "Store account"])
      assert(!JSON.stringify(denied.data).includes(name));

    await store.update("agent", second.id, { intervalMinutes: 0 });
    const paused = await patch(admin, replaced.data.revision);
    assert.equal(paused.status, 409);
    assert.deepEqual(
      paused.data.schedules.map((s: { scheduled: boolean }) => s.scheduled),
      [true, false],
    );
    assert.notEqual(paused.data.revision, replaced.data.revision);
    const addition = await create("New checkout");
    const added = await patch(admin, paused.data.revision);
    assert.equal(added.status, 409);
    assert.deepEqual(
      added.data.schedules.map((s: { id: string }) => s.id),
      [first.id, second.id, addition.id],
    );
    await store.update("agent", addition.id, {
      archivedAt: new Date().toISOString(),
    });
    const removed = await patch(admin, added.data.revision);
    assert.equal(removed.status, 409);
    assert.deepEqual(removed.data.schedules, paused.data.schedules);
    assert.deepEqual(await defaults(), {});

    // The last agent needs a connector. A refusal there rolls back earlier saves.
    await store.update("agent", own.id, {
      execution: "local_worker",
      connectorId: randomUUID(),
    });
    const stale = await patch(admin, removed.data.revision);
    assert.equal(stale.status, 409);
    assert.deepEqual(stale.data.schedules, removed.data.schedules);
    assert.notEqual(stale.data.revision, removed.data.revision);
    const prior = await store.list("agent");
    const refused = await patch(admin, stale.data.revision);
    assert.equal(refused.status, 409);
    assert.match(refused.data.error, /connector is unavailable/);
    assert.deepEqual(await store.list("agent"), prior);
    assert.deepEqual(await defaults(), {});
    await store.update("agent", own.id, {
      execution: "openai_hosted",
      connectorId: undefined,
    });

    const access = {
      id: "synthetic",
      owner,
      actor: `clerk:${admin}`,
      scopes: ["admin", "write", "read", "run"],
      role: "admin",
    };
    const tool = await callCustomerTool(
      "lux_patch_account_launch_defaults",
      { body, idempotencyKey: randomUUID() },
      access,
    );
    assert.equal(tool.isError, true);
    const { status, result } = JSON.parse(
      (tool.content[0] as { text: string }).text,
    );
    assert.equal(status, 409, JSON.stringify(result));
    assert.deepEqual(result.schedules, paused.data.schedules);
    const [direct, generic] = await Promise.all([
      patch(admin, result.revision),
      callCustomerTool(
        "lux_call",
        {
          method: "PATCH",
          path,
          body: { ...body, confirmScheduleChanges: result.revision },
          idempotencyKey: randomUUID(),
        },
        access,
      ),
    ]);
    const mcp = JSON.parse((generic.content[0] as { text: string }).text);
    assert.deepEqual([direct.status, mcp.status].sort(), [200, 409]);
    assert.deepEqual(
      (direct.status === 409 ? direct.data : mcp.result).schedules,
      [],
    );
    assert.deepEqual(await defaults(), { model: body.model });
    for (const agent of [first, second, own]) {
      const saved = await store.get("agent", agent.id);
      assert.equal(saved.model, body.model);
      assert.equal(saved.schedulePaymentMethod, "customer_key");
      assert.equal(
        saved.intervalMinutes,
        agent === second ? 0 : agent.intervalMinutes,
      );
    }
    assert.equal((await store.get("agent", archived.id)).model, archived.model);
    assert.equal(
      (await store.get("agent", archived.id)).schedulePaymentMethod,
      "prepaid",
    );
  },
);
