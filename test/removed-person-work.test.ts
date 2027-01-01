// A person removed from a self-hosted server leaves nothing running in their own
// workspace: no scheduled run, automatic check or fix, waiting start or alert.
// Findings and history stay. Real PostgreSQL and the real dispatcher.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { enterpriseFixture } from "./enterprise-fixture.ts";
import { dispatch } from "../src/dispatch.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { createFindingTeamInvite } from "../src/finding-queue.ts";
import {
  createAccountFromInvitation,
  readSession,
  removePerson,
  stopFormerWork,
} from "../src/local-accounts.ts";
import { continueRun } from "../src/hosted-runs.ts";
import { reportFixCheckToLinear } from "../src/linear-sync.ts";
import { PostgresStore } from "../src/postgres.ts";
import {
  removedPersonWorkspaces,
  stopRemovedPersonWork,
} from "../src/removed-person-work.ts";
import { startManualRun } from "../src/run-admission.ts";
import { captureScheduleWaits } from "../src/schedule-waits.ts";
import { seal } from "../src/secrets.ts";

const HOUR = 3600000;

test(
  "work in a removed person's own workspace",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const f = await enterpriseFixture("removed-person-work");
    t.after(() => f.close());
    Object.assign(process.env, {
      LUX_IDENTITY: "local",
      LUX_OWNER_EMAIL: "owner@example.test",
      LUX_OWNER_PASSWORD: "a long enough password",
    });
    t.after(() => {
      delete process.env.LUX_IDENTITY;
    });
    const requests: string[] = [];
    t.mock.method(
      globalThis,
      "fetch",
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const { url } = new Request(input, init);
        requests.push(url);
        if (url.startsWith("https://api.linear.app/"))
          return Response.json({ data: { issue: null } });
        const model = { id: "gpt-6.2-sol", object: "model" };
        return Response.json(
          url.endsWith("/models") ? { object: "list", data: [model] } : model,
        );
      },
    );

    const person = async (name: string) => {
      const id = randomUUID();
      await f.pool.query(
        "INSERT INTO lux_local_people(id,email,sign_in_revision) VALUES($1,$2,$3)",
        [id, `${name}@example.test`, randomUUID()],
      );
      return id;
    };
    // A workspace with everything that starts runs or sends messages.
    const workspace = async (owner: string, due = -1000) => {
      const store = new PostgresStore(owner, f.pool);
      await store.query(
        "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
        [owner, seal("sk-offline-test-key", `${owner}:openai`)],
      );
      const project = await store.insert("project", {
        ...projectSchema.parse({ origin: "https://shop.example.test" }),
        verificationSettings: {
          enabled: true,
          maxCostCents: 25,
          totalBudgetCents: 100,
        },
        verificationEnabledAt: new Date().toISOString(),
        repairSettings: { enabled: true, repository: "acme/shop" },
        repairEnabledAt: new Date().toISOString(),
      } as never);
      const add = (schedule: object, nextRunAt?: number) =>
        store.insert("agent", {
          ...agentSchema.parse({
            projectId: project.id,
            mode: "vanilla",
            maxCostCents: 100,
            ...schedule,
          }),
          ...(nextRunAt ? { nextRunAt } : {}),
        });
      const hourly = await add({ intervalMinutes: 60 }, Date.now() + due);
      await add({ cronExpression: "0 9 * * *" }, Date.now() + HOUR);
      const waiting = await add({});
      await store.query(
        `INSERT INTO lux_run_admissions(id,owner,agent_id,request,authority,agent_revision,reason,next_attempt_at)
         VALUES($1,$2,$3,'{}',$4,'legacy','{"kind":"retry"}',now()+make_interval(secs=>$5))`,
        [
          randomUUID(),
          owner,
          waiting.id,
          { actor: owner, delegatedScopes: ["run"] },
          due / 1000,
        ],
      );
      await store.update("agent", waiting.id, {
        queuedStart: { id: randomUUID(), requestedAt: "now" },
      });
      const installation = Math.floor(Math.random() * 1e9);
      await store.query(
        "INSERT INTO lux_github_installations(owner,installation_id,account_login,github_user_id,access_box) VALUES($1,$2,'acme',1,'unused')",
        [owner, installation],
      );
      const rule = randomUUID();
      await store.query(
        "INSERT INTO lux_deployment_rules(id,owner,installation_id,repository_id,repository_name,agent_id) VALUES($1,$2,$3,7,'acme/shop',$4)",
        [rule, owner, installation, hourly.id],
      );
      await store.query(
        `INSERT INTO lux_preview_checks(id,owner,rule_id,repository,deployment_id,sha,preview_origin,next_attempt_at)
         VALUES($1,$2,$3,'acme/shop',1,'abc','https://preview.example.test',now()+interval '1 hour')`,
        [randomUUID(), owner, rule],
      );
      const run = (state: string) =>
        store.insert("run", {
          execution: "openai_hosted",
          agentId: waiting.id,
          snapshot: { project, agent: waiting },
          state,
          phase: "explore",
          verifierSessionIds: [],
          actions: 0,
          deadline: Date.now() + HOUR,
          cleanPasses: 0,
          discoveryVersion: 1,
          uncertainWrite: false,
          ...(state === "completed"
            ? { completedAt: new Date().toISOString() }
            : {}),
        } as never);
      const done = await run("completed");
      const active = await run("paused");
      const finding = randomUUID();
      await store.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'finding',$2,$3)",
        [
          owner,
          finding,
          JSON.stringify({
            id: finding,
            projectId: project.id,
            runId: done.id,
            title: "Cart total is wrong",
            surface: "Cart",
            expected: "One price",
            actual: "Two prices",
            severity: "high",
            status: "confirmed",
            evidenceIds: [],
            createdAt: new Date(Date.now() - HOUR).toISOString(),
          }),
        ],
      );
      // An email, and addresses for Slack and Discord that were pasted by hand.
      for (const [kind, target] of [
        ["email", "mailto:bob@example.test"],
        ["slack", "https://hooks.slack.com/services/T0/B0/x"],
        ["discord", "https://discord.com/api/webhooks/1/x"],
      ] as const) {
        const id = randomUUID();
        await store.query(
          "INSERT INTO lux_webhooks(id,owner,kind,target_box,secret_box) VALUES($1,$2,$3,$4,$5)",
          [
            id,
            owner,
            kind,
            seal(target, `${owner}:webhook:${id}:target`),
            seal("secret", `${owner}:webhook:${id}:secret`),
          ],
        );
        await store.query(
          "INSERT INTO lux_webhook_deliveries(id,owner,webhook_id,finding_id,next_attempt_at) VALUES($1,$2,$3,$4,now()+make_interval(secs=>$5))",
          [randomUUID(), owner, id, finding, due / 1000],
        );
      }
      return { store, hourly, waiting, active, finding };
    };
    type Workspace = Awaited<ReturnType<typeof workspace>>;
    // Schedules, waiting starts, automatic checks and fixes, deployment rules,
    // preview checks, alert destinations, waiting alerts and runs in progress.
    const remains = async ({ store }: Workspace) =>
      (
        await f.pool.query(
          `SELECT ARRAY[
            (SELECT count(*) FROM lux_records WHERE owner=$1 AND kind='agent' AND (data ? 'nextRunAt' OR data ? 'cronExpression' OR (data->>'intervalMinutes')::int>0)),
            (SELECT count(*) FROM lux_run_admissions WHERE owner=$1),
            (SELECT count(*) FROM lux_records WHERE owner=$1 AND kind='agent' AND data ? 'queuedStart'),
            (SELECT count(*) FROM lux_records WHERE owner=$1 AND data#>>'{verificationSettings,enabled}'='true'),
            (SELECT count(*) FROM lux_records WHERE owner=$1 AND data#>>'{repairSettings,enabled}'='true'),
            (SELECT count(*) FROM lux_deployment_rules WHERE owner=$1 AND enabled),
            (SELECT count(*) FROM lux_preview_checks WHERE owner=$1 AND state='waiting'),
            (SELECT count(*) FROM lux_webhooks WHERE owner=$1),
            (SELECT count(*) FROM lux_webhook_deliveries WHERE owner=$1),
            (SELECT count(*) FROM lux_records WHERE owner=$1 AND kind='run' AND data->>'state' NOT IN ('completed','stopped','stopping'))
          ]::int[] AS n`,
          [store.owner],
        )
      ).rows[0].n as number[];
    const everything = [2, 1, 1, 1, 1, 1, 1, 3, 3, 1];
    const nothing = everything.map(() => 0);
    // Projects, agents, runs and findings.
    const history = async ({ store, finding }: Workspace) => [
      (await store.list("project")).length,
      (await store.list("agent")).length,
      (await store.list("run")).length,
      (await store.get("finding", finding)).title,
    ];
    const kept = [1, 3, 2, "Cart total is wrong"];

    // Lux reads the linked Linear issue before it reports a finished check.
    const report = async ({ store, finding }: Workspace) => {
      await store.query(
        "INSERT INTO lux_linear_connections(owner,workspace_id,workspace_name,access_box,refresh_box,expires_at,scope) VALUES($1,'acme','Acme',$2,$3,now()+interval '1 day','read,write')",
        [
          store.owner,
          seal("access", `${store.owner}:linear:access`),
          seal("refresh", `${store.owner}:linear:refresh`),
        ],
      );
      await store.query(
        "INSERT INTO lux_linear_links(owner,finding_id,issue_id,issue_identifier,issue_url) VALUES($1,$2,'issue','ENG-1','https://linear.app/acme/issue/ENG-1')",
        [store.owner, finding],
      );
      await reportFixCheckToLinear(store, finding, {
        state: "passed",
        runId: randomUUID(),
      } as Parameters<typeof reportFixCheckToLinear>[2]);
      return requests.splice(0).length;
    };

    // Everyone else: the server owner, another person, a company and an account
    // of the hosted service.
    const others: Workspace[] = [];
    for (const owner of [
      "local:owner",
      `local:${await person("carol")}`,
      `workspace:${randomUUID()}`,
      `clerk:user_${randomUUID().replaceAll("-", "")}`,
    ])
      others.push(await workspace(owner, HOUR));
    const untouched = async () => {
      // Only a removed person's work can be stopped.
      for (const other of others) await stopRemovedPersonWork(other.store);
      for (const other of others)
        assert.deepEqual(await remains(other), everything);
    };

    // On removal.
    const bob = await person("bob");
    const bobs = await workspace(`local:${bob}`);
    assert.deepEqual(await remains(bobs), everything);
    await captureScheduleWaits(f.pool, Date.now());
    const waits = async () =>
      (
        await f.pool.query("SELECT FROM lux_schedule_waits WHERE owner=$1", [
          bobs.store.owner,
        ])
      ).rowCount;
    assert.equal(await waits(), 1);
    await removePerson(bob);
    assert.equal(await waits(), 0);
    assert.deepEqual(await remains(bobs), nothing);
    assert.deepEqual(await history(bobs), kept);
    assert.equal(
      (await bobs.store.get("run", bobs.active.id)).stopReason,
      "Account removed",
    );
    await dispatch();
    assert.deepEqual(await history(bobs), kept);
    assert.equal(
      (await bobs.store.get("run", bobs.active.id)).state,
      "stopped",
    );
    assert.deepEqual(requests, []);
    assert.deepEqual(await removedPersonWorkspaces(), []);
    // A request can arrive before the removal and go on after it.
    const disabled = { status: 403, message: "Account access is disabled." };
    await assert.rejects(
      continueRun(bobs.store, bobs.active.id, {
        requestId: randomUUID(),
        expectedContinuation: 0,
        additionalActions: 10,
        additionalMinutes: 5,
      }),
      disabled,
    );
    assert.equal(await report(others[1]!), 1);
    assert.equal(await report(bobs), 0);
    await assert.rejects(startManualRun(bobs.store, bobs.waiting.id), disabled);
    await untouched();

    // The regular job finishes a removal, also when one workspace fails.
    const dan = await person("dan");
    const dans = await workspace(`local:${dan}`);
    const eve = await person("eve");
    const eves = await workspace(`local:${eve}`);
    await f.pool.query(
      "UPDATE lux_local_people SET removed_at=now() WHERE id=ANY($1)",
      [[dan, eve]],
    );
    delete process.env.LUX_IDENTITY;
    await dispatch(undefined, undefined, false);
    process.env.LUX_IDENTITY = "local";
    assert.deepEqual(await remains(dans), everything);
    await f.pool.query(
      `CREATE FUNCTION refuse_stop() RETURNS trigger LANGUAGE plpgsql AS
       $$ BEGIN RAISE EXCEPTION 'This workspace fails.'; END $$`,
    );
    await f.pool.query(
      `CREATE TRIGGER refuse_stop BEFORE DELETE ON lux_webhooks
       FOR EACH ROW WHEN (OLD.owner='${eves.store.owner}') EXECUTE FUNCTION refuse_stop()`,
    );
    await dispatch();
    assert.deepEqual(await remains(dans), nothing);
    assert.deepEqual(await history(dans), kept);
    assert.deepEqual(await history(eves), kept);
    const alerts = await f.pool.query(
      "SELECT DISTINCT status,attempts FROM lux_webhook_deliveries WHERE owner=$1 AND finding_id=$2",
      [eves.store.owner, eves.finding],
    );
    assert.deepEqual(alerts.rows, [{ status: "pending", attempts: 0 }]);
    assert.deepEqual(requests, []);
    // The other parts end although one keeps failing.
    assert.deepEqual(await remains(eves), [0, 0, 0, 0, 0, 0, 0, 3, 3, 0]);
    // The account counts for a start, not whether the other steps are finished.
    await assert.rejects(startManualRun(eves.store, eves.hourly.id), disabled);
    await f.pool.query("DROP TRIGGER refuse_stop ON lux_webhooks");
    await dispatch();
    assert.deepEqual(await remains(eves), nothing);
    assert.deepEqual(await history(eves), kept);
    await untouched();

    // The same when the first part, the runs, fails during the removal.
    const ivy = await person("ivy");
    const ivys = await workspace(`local:${ivy}`, HOUR);
    await f.pool.query(
      `CREATE TRIGGER refuse_stop BEFORE UPDATE ON lux_records
       FOR EACH ROW WHEN (OLD.owner='${ivys.store.owner}' AND OLD.kind='run') EXECUTE FUNCTION refuse_stop()`,
    );
    await assert.rejects(removePerson(ivy));
    assert.deepEqual(await remains(ivys), [0, 0, 0, 0, 0, 0, 0, 0, 0, 1]);
    await f.pool.query("DROP TRIGGER refuse_stop ON lux_records");
    await stopFormerWork();
    assert.deepEqual(await remains(ivys), nothing);

    // One kind of work is enough for the regular job to find a workspace.
    const everyKind = {
      agent:
        "UPDATE lux_records SET data=data-'nextRunAt'-'cronExpression'||'{\"intervalMinutes\":0}' WHERE owner=$1 AND kind='agent'",
      start: "DELETE FROM lux_run_admissions WHERE owner=$1",
      project:
        "UPDATE lux_records SET data=data-'verificationSettings'-'repairSettings' WHERE owner=$1 AND kind='project'",
      rule: "UPDATE lux_deployment_rules SET enabled=false WHERE owner=$1",
      preview: "UPDATE lux_preview_checks SET state='skipped' WHERE owner=$1",
      run: "UPDATE lux_records SET data=data||'{\"state\":\"stopped\"}' WHERE owner=$1 AND kind='run'",
      destination: "DELETE FROM lux_webhooks WHERE owner=$1",
    };
    for (const kind of Object.keys(everyKind)) {
      const id = await person(`only-${kind}`);
      const one = await workspace(`local:${id}`, HOUR);
      for (const [other, remove] of Object.entries(everyKind))
        if (other !== kind) await f.pool.query(remove, [one.store.owner]);
      await f.pool.query(
        "UPDATE lux_local_people SET removed_at=now() WHERE id=$1",
        [id],
      );
      assert.deepEqual(
        await removedPersonWorkspaces(),
        [one.store.owner],
        kind,
      );
      await stopFormerWork();
      assert.deepEqual(await removedPersonWorkspaces(), [], kind);
    }

    // A blocked run whose worker is gone has nothing left to stop.
    const fay = await person("fay");
    const fays = await workspace(`local:${fay}`, HOUR);
    await fays.store.update("run", fays.active.id, {
      state: "blocked",
      execution: "local_worker",
    });
    await f.pool.query(
      "INSERT INTO lux_jobs(run_id,owner,token_hash,token_box,attempt_id,expires_at,state) VALUES($1,$2,'','',$3,now(),'retired')",
      [fays.active.id, fays.store.owner, randomUUID()],
    );
    await removePerson(fay);
    assert.equal(
      (await fays.store.get("run", fays.active.id)).state,
      "blocked",
    );
    assert.deepEqual(await removedPersonWorkspaces(), []);

    // A blocked run can still have a worker, which has to go.
    const gil = await person("gil");
    const gils = await workspace(`local:${gil}`, HOUR);
    await removePerson(gil);
    await gils.store.update("run", gils.active.id, {
      state: "blocked",
      execution: "local_worker",
    });
    await f.pool.query(
      "INSERT INTO lux_jobs(run_id,owner,token_hash,token_box,attempt_id,expires_at,state) VALUES($1,$2,'','',$3,now()+interval '1 hour','active')",
      [gils.active.id, gils.store.owner, randomUUID()],
    );
    assert.deepEqual(await removedPersonWorkspaces(), [gils.store.owner]);
    await stopFormerWork();
    assert.deepEqual(await removedPersonWorkspaces(), []);
    assert.equal(
      (
        await f.pool.query(
          "SELECT expires_at<=now() AS ended FROM lux_jobs WHERE run_id=$1",
          [gils.active.id],
        )
      ).rows[0].ended,
      true,
    );
    await f.pool.query("DELETE FROM lux_jobs WHERE owner=$1", [
      gils.store.owner,
    ]);

    // A person who is invited again starts with an empty workspace.
    const invitation = await createFindingTeamInvite(
      new PostgresStore("local:owner", f.pool),
      "owner",
      { email: "bob@example.test" },
      "https://lux.example.test",
    );
    const { value } = await createAccountFromInvitation(
      "findingInvite",
      new URL(invitation.inviteUrl).searchParams.get("token")!,
      "another long password",
    );
    const back = new PostgresStore(
      `local:${(await readSession(value))!.personId}`,
      f.pool,
    );
    assert.notEqual(back.owner, bobs.store.owner);
    assert.deepEqual(await back.list("agent"), []);
    await dispatch();
    assert.deepEqual(await remains(bobs), nothing);
    assert.deepEqual(await history(bobs), kept);
    assert.deepEqual(requests, []);
  },
);
