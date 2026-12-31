// Failure modes: a request approved for an hour keeps working after its owner
// ends that approval or the hour passes; a one-time approval stops working.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import {
  decideActionApproval,
  endActionGrant,
  gateAgentAction,
  listActionApprovals,
} from "../src/action-approvals.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { hostedAPI } from "../src/hosted-api.ts";

test(
  "a standing approval stops when its owner ends it or its time passes",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const url = new URL(process.env.LUX_TEST_DATABASE_URL!);
    assert.match(url.pathname, /^\/lux_test_[a-z0-9_]+$/);
    const admin = new Pool({ connectionString: url.href });
    const schema = `standing_approval_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE SCHEMA ${schema}`);
    url.searchParams.set("options", `-c search_path=${schema}`);
    Object.assign(process.env, {
      DATABASE_URL: url.href,
      LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
      APP_ORIGIN: "https://lux.example.test",
    });
    const pool = database();
    t.after(async () => {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    });
    await migrate(pool);

    const owner = "clerk:user_customer";
    const store = new PostgresStore(owner);
    const access = {
      id: "chat:standing-approval",
      owner,
      scopes: ["read", "write"],
    };
    const inviteRequest = (email: string, ending = "") =>
      new Request(
        `https://lux.example.test/api/v1/findings/team/invites${ending}`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email, role: "member" }),
        },
      );
    const invite = (email: string) =>
      gateAgentAction(store, access, inviteRequest(email));
    const canonical = await hostedAPI(
      inviteRequest("single-slash@example.test", "/"),
      owner,
      access,
      store,
    );
    assert.equal(canonical.status, 403);
    await assert.rejects(
      hostedAPI(
        inviteRequest("double-slash@example.test", "//"),
        owner,
        access,
        store,
      ),
      { status: 404 },
    );
    const approve = async (email: string, duration: "once" | "hour") => {
      const asked = await invite(email);
      assert(asked.kind === "approval");
      const { approval } = await asked.response.json();
      await decideActionApproval(
        store,
        approval.id,
        { decision: "approve", duration },
        undefined,
      );
    };
    const grants = async () => (await listActionApprovals(store)).grants;

    // The owner ends it before the agent repeats the request it asked about.
    await approve("ended@one.example.test", "hour");
    await endActionGrant(store, (await grants())[0]!.id);
    assert.equal((await invite("ended@one.example.test")).kind, "approval");

    // The same when its time passes.
    await approve("expired@two.example.test", "hour");
    await pool.query(
      "UPDATE lux_action_grants SET expires_at=now()-interval '1 second' WHERE id=$1",
      [(await grants())[0]!.id],
    );
    assert.equal((await invite("expired@two.example.test")).kind, "approval");

    // While it lasts it covers repeats, and a one-time approval works once.
    await approve("lasting@three.example.test", "hour");
    for (let use = 0; use < 2; use++)
      assert.equal(
        (await invite("lasting@three.example.test")).kind,
        "approved",
      );
    await approve("once@four.example.test", "once");
    assert.equal((await invite("once@four.example.test")).kind, "approved");
    assert.equal((await invite("once@four.example.test")).kind, "approval");
  },
);
