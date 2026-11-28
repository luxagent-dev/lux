// Only an operator can acknowledge independently confirmed target cleanup, and
// only after compute is closed. This fixture really deletes and checks an
// authenticated target resource before making that acknowledgement.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { PostgresStore } from "../src/postgres.ts";
import { projectSchema, agentSchema } from "../src/domain.ts";
import { requestAccountDeletion } from "../src/account-openai.ts";
import { seal } from "../src/secrets.ts";
import { createCustomerTarget } from "./customer-target.ts";
import { acknowledgeDeletedAccountCleanup } from "../src/deleted-account-recovery.ts";

test(
  "operator recovery releases access only after independent target cleanup",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async () => {
    const url = new URL(process.env.LUX_TEST_DATABASE_URL!);
    assert.match(url.pathname, /^\/lux_test_/);
    const admin = new Pool({ connectionString: url.toString() }),
      schema = `recovery_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE SCHEMA ${schema}`);
    url.searchParams.set("options", `-c search_path=${schema}`);
    const pool = new Pool({
        connectionString: url.toString(),
        statement_timeout: 5000,
      }),
      userId = `user_deleted_${randomUUID()}`;
    const owner = new PostgresStore(`clerk:${userId}`, pool),
      operator = new PostgresStore("clerk:user_operator", pool);
    Object.assign(process.env, {
      LUX_OPERATOR_USER_IDS: "user_operator",
      LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
    });
    const target = await createCustomerTarget();
    try {
      await migrate(pool);
      const project = await owner.insert(
        "project",
        projectSchema.parse({ origin: target.origin }),
      );
      const agent = await owner.insert(
        "agent",
        agentSchema.parse({ projectId: project.id, mode: "vanilla" }),
      );
      const run = await owner.insert("run", {
        execution: "openai_hosted",
        agentId: agent.id,
        snapshot: { project, agent },
        state: "running",
        phase: "explore",
        verifierSessionIds: [],
        actions: 0,
        deadline: Date.now() + 60000,
        cleanPasses: 0,
        discoveryVersion: 1,
        uncertainWrite: true,
      });
      await owner.query(
        "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
        [owner.owner, seal("sk-test-only", `${owner.owner}:openai`)],
      );
      await owner.query(
        "INSERT INTO lux_secrets(owner,project_id,name,value) VALUES($1,$2,'login',$3)",
        [
          owner.owner,
          project.id,
          seal(
            JSON.stringify(target.login),
            `${owner.owner}:${project.id}:login`,
          ),
        ],
      );
      const login = await fetch(target.origin + "/api/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(target.login),
      });
      const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
      const saved = await (
        await fetch(target.origin + "/api/addresses", {
          method: "POST",
          headers: { cookie, "content-type": "application/json" },
          body: JSON.stringify({ street: "10 Main Street", apartment: "4B" }),
        })
      ).json();
      const path = `/api/addresses/${saved.id}`;
      assert.equal(
        (await fetch(target.origin + path, { headers: { cookie } })).status,
        200,
      );
      const resource = await owner.insert("resource", {
        runId: run.id,
        label: "Disposable delivery address",
        method: "DELETE",
        url: path,
        verifyUrl: path,
        absentStatus: 404,
        identity: "explorer",
        contextId: "fixture-original-identity",
        phase: "explore",
        state: "pending",
      });
      const extraPath = `/api/addresses/${randomUUID()}`;
      const extra = await owner.insert("resource", {
        runId: run.id,
        label: "Unconfirmed second address",
        method: "DELETE",
        url: extraPath,
        verifyUrl: extraPath,
        absentStatus: 404,
        identity: "explorer",
        contextId: "fixture-original-identity",
        phase: "explore",
        state: "pending",
      });
      const session = `fixture_${randomUUID()}`;
      await owner.query(
        "INSERT INTO lux_sessions(session_id,run_id,owner) VALUES($1,$2,$3)",
        [session, run.id, owner.owner],
      );
      await requestAccountDeletion(owner);
      const input = {
        userId,
        runId: run.id,
        resourceIds: [resource.id],
        resolveUncertainWrite: true,
        confirmation:
          "The original target identity deleted the address and independently confirmed its absence.",
      };
      const access = {
        id: "fixture-operator",
        owner: operator.owner,
        scopes: ["observe", "cleanup"],
      };
      await assert.rejects(
        acknowledgeDeletedAccountCleanup(owner, input, {
          id: "fixture-owner",
          owner: owner.owner,
          scopes: ["observe", "cleanup"],
        }),
        /Operator/,
      );
      await assert.rejects(
        acknowledgeDeletedAccountCleanup(operator, input, {
          ...access,
          scopes: ["observe"],
        }),
        /cleanup/,
      );
      await assert.rejects(
        acknowledgeDeletedAccountCleanup(operator, input, access),
        /compute|sessions|cleanup/i,
      );
      assert.equal((await owner.get("resource", resource.id)).state, "pending");
      await assert.rejects(
        acknowledgeDeletedAccountCleanup(
          operator,
          { ...input, userId: "user_operator" },
          access,
        ),
        /deleted customer account/i,
      );
      await assert.rejects(
        acknowledgeDeletedAccountCleanup(
          operator,
          { ...input, userId: "user_active" },
          access,
        ),
        /deleted/i,
      );
      await assert.rejects(
        acknowledgeDeletedAccountCleanup(
          operator,
          { ...input, confirmation: "ok" },
          access,
        ),
      );
      // Independent operator work uses the same authenticated target identity.
      assert.equal(
        (
          await fetch(target.origin + path, {
            method: "DELETE",
            headers: { cookie },
          })
        ).status,
        204,
      );
      assert.equal(
        (await fetch(target.origin + path, { headers: { cookie } })).status,
        404,
      );
      assert.deepEqual(
        await (
          await fetch(target.origin + "/api/addresses", { headers: { cookie } })
        ).json(),
        [],
      );
      await owner.query("UPDATE lux_sessions SET closed=true WHERE owner=$1", [
        owner.owner,
      ]);
      await owner.update("run", run.id, { state: "stopped" });
      await assert.rejects(
        acknowledgeDeletedAccountCleanup(
          operator,
          { ...input, resourceIds: [randomUUID()] },
          access,
        ),
        /resource|Resource/,
      );
      await assert.rejects(
        acknowledgeDeletedAccountCleanup(operator, input, access),
        /all pending resources/i,
      );
      assert.equal((await owner.get("resource", resource.id)).state, "pending");
      assert.equal(
        (await fetch(target.origin + extraPath, { headers: { cookie } }))
          .status,
        404,
      );
      const partial = await acknowledgeDeletedAccountCleanup(
        operator,
        { ...input, resourceIds: [extra.id], resolveUncertainWrite: false },
        access,
      );
      assert.equal(partial.cleanupComplete, false);
      assert.equal(partial.cleanupAccessRetained, true);
      assert.equal((await owner.get("run", run.id)).uncertainWrite, true);
      const acknowledged = await acknowledgeDeletedAccountCleanup(
        operator,
        input,
        access,
      );
      assert.equal(acknowledged.cleanupComplete, true);
      const recovered = await owner.get("resource", resource.id);
      assert.equal(recovered.state, "complete");
      assert(recovered.cleanupAcknowledgement);
      assert.equal(recovered.cleanupAcknowledgement.operator, operator.owner);
      assert.equal(
        recovered.cleanupAcknowledgement.confirmation,
        input.confirmation,
      );
      assert.equal((await owner.get("run", run.id)).uncertainWrite, false);
      assert.equal(
        (
          await owner.query("SELECT 1 FROM lux_secrets WHERE owner=$1", [
            owner.owner,
          ])
        ).rowCount,
        0,
      );
      assert.equal(
        (
          await owner.query(
            "SELECT value FROM lux_openai_keys WHERE owner=$1",
            [owner.owner],
          )
        ).rows[0].value,
        null,
      );
      const audit = (await owner.forRun("event", run.id)).find((event) =>
        event.message.includes("Operator acknowledged"),
      );
      assert(audit);
      assert(audit.message.includes(operator.owner));
      assert(audit.message.includes(input.confirmation));
      let releaseDeletion!: () => void, markDeletion!: () => void;
      const deletionHeld = new Promise<void>((resolve) => {
        markDeletion = resolve;
      });
      const deletionReleased = new Promise<void>((resolve) => {
        releaseDeletion = resolve;
      });
      const deletingActor = operator.transaction(async () => {
        await operator.query(
          "INSERT INTO lux_openai_keys(owner,deleted_at) VALUES($1,now()) ON CONFLICT(owner) DO UPDATE SET deleted_at=now()",
          [operator.owner],
        );
        markDeletion();
        await deletionReleased;
      });
      await deletionHeld;
      let settled = false;
      const late = acknowledgeDeletedAccountCleanup(
        operator,
        input,
        access,
      ).then(
        (value) => {
          settled = true;
          return { value, error: undefined as Error | undefined };
        },
        (error) => {
          settled = true;
          return { value: undefined, error: error as Error };
        },
      );
      let blocked = false;
      try {
        const deadline = Date.now() + 5000;
        while (!settled && !blocked && Date.now() < deadline) {
          blocked = (
            await pool.query(
              "SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event='advisory' AND query LIKE '%pg_advisory_xact_lock%') AS blocked",
            )
          ).rows[0].blocked;
          if (!settled && !blocked)
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
      } finally {
        releaseDeletion();
        await deletingActor;
      }
      const lateResult = await late;
      assert(
        blocked,
        "Recovery must serialize with deletion of the operator account",
      );
      assert.match(lateResult.error?.message || "", /Account is deleted/);
      await operator.query("DELETE FROM lux_openai_keys WHERE owner=$1", [
        operator.owner,
      ]);
      const events = (await owner.forRun("event", run.id)).length;
      assert.deepEqual(
        await acknowledgeDeletedAccountCleanup(operator, input, access),
        acknowledged,
      );
      assert.equal(
        (await owner.forRun("event", run.id)).length,
        events,
        "Retry cannot duplicate the acknowledgement audit",
      );
      await mkdir("test-results/queue/readiness/f08-recovery", {
        recursive: true,
      });
      await writeFile(
        "test-results/queue/readiness/f08-recovery/receipt.json",
        JSON.stringify(
          {
            passed: true,
            runId: run.id,
            resourceId: resource.id,
            authorizationChecked: true,
            openComputeRejected: true,
            independentTargetDeletion: 204,
            independentAbsence: 404,
            credentialsErased: true,
            retryIdempotent: true,
            partialCleanup: {
              complete: partial.cleanupComplete,
              accessRetained: partial.cleanupAccessRetained,
            },
            operatorDeletion: {
              serialized: blocked,
              error: lateResult.error?.message,
            },
            selfAccountRejected: true,
            provider:
              "Synthetic closed-session acknowledgement; real authenticated target HTTP",
          },
          null,
          2,
        ),
      );
    } finally {
      await target.close();
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  },
);
