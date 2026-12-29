// Private repositories on real PostgreSQL, with the real API, run lifecycle and
// report saving. Only GitHub, storage and the model provider are stand-ins.
//
// Failures: someone who can't connect GitHub adds a private repository, or
// reads its branches; a run starts, a report is saved or a message is sent
// after access was lost; an outage ends a run or counts as lost access; a
// repository that turned private, was renamed or was transferred keeps being
// read by its old name or for its new owner; the person who connected GitHub
// left the company; quoted code is in the finding, a log, an export, an alert
// or a public issue, or outlives the run's evidence; code that the agent pasted
// into an explanation is saved; another workspace reads the code.
import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { useAfterResponse } from "../src/after-response.ts";
import { MODEL } from "../src/domain.ts";
import type { Agent, Project, Run } from "../src/domain.ts";
import { deleteExpiredEvidence } from "../src/evidence-retention.ts";
import {
  disconnectInstallation,
  receiveGithubWebhook,
} from "../src/github-deployments.ts";
import { csrf, hostedAPI } from "../src/hosted-api.ts";
import { command, enqueue } from "../src/hosted-runs.ts";
import { deliverPendingWebhooks } from "../src/outgoing-webhook.ts";
import { PostgresStore } from "../src/postgres.ts";
import {
  openPrivateRepository,
  restoreRepositoryAccess,
  loseRepositoryAccess,
} from "../src/private-repositories.ts";
import { AgentsAPI } from "../src/provider.ts";
import { captureSessionTrace } from "../src/traces.ts";
import { seal } from "../src/secrets.ts";
import { reconcileVanillaRun } from "../src/vanilla.ts";
import {
  gitArchive,
  INSTALLATION_ID,
  privateGithub,
  REPOSITORY_ID,
} from "./private-github.ts";

const COMMIT = "a".repeat(40);
const MARKER = "SECRET_RATE";
const CODE = [
  "export function total(items: Item[]) {",
  "  let sum = 0;",
  `  for (let i = 1; i < items.length * ${MARKER}; i++) {`,
  `    sum += items[i].price * ${MARKER} * items[i].quantity;`,
  "  }",
  "  return sum;",
  "}",
].join("\n");
const QUOTE = CODE.split("\n").slice(2, 4).join("\n");
const add = { installationId: INSTALLATION_ID, repositoryId: REPOSITORY_ID };

const report = (title = "The first item is free") => ({
  findings: [
    {
      title,
      severity: "high",
      impact: "Customers pay too little.",
      expected: "The total includes every item.",
      actual: `${title}, so the total is too low.`,
      rootCause: `The loop is wrong: ${QUOTE}`,
      steps: "Call `total` with one item.\nRead the result.",
      suggestedFix: "Start the loop at 0.",
      evidence: `I read ${CODE}`,
      code: [{ path: "src/total.ts", line: 3, text: QUOTE }],
      duplicateOf: null,
    },
  ],
  blockers: [],
  coverage: { tested: ["Order totals"], notTested: [] },
  blockersStoppedTesting: false,
});

// A session that shows its code in every kind of step, then ends with a report.
class ReadingAPI extends AgentsAPI {
  sessions = 0;
  input = "";
  running = false;
  cancelled = 0;
  deleted = 0;
  request?: ReturnType<AgentsAPI["vanillaRequest"]>;
  answer: string;
  constructor(answer: unknown = report()) {
    super("synthetic-private");
    this.answer = typeof answer === "string" ? answer : JSON.stringify(answer);
  }
  view(status: string) {
    return {
      id: "sesn_private",
      status,
      usage: {
        input_tokens: 1000,
        input_tokens_details: { cached_tokens: 0 },
        output_tokens: 100,
        output_tokens_details: { reasoning_tokens: 0 },
        total_tokens: 1100,
      },
    } as Awaited<ReturnType<AgentsAPI["createVanilla"]>>;
  }
  override async createVanilla(
    ...args: Parameters<AgentsAPI["createVanilla"]>
  ) {
    this.sessions++;
    this.input = args[0];
    this.request = this.vanillaRequest(...args);
    return { ...this.view("in_progress"), id: `sesn_${randomUUID()}` };
  }
  override async retrieve(_id: string, observe = true) {
    const session = this.view(this.running ? "in_progress" : "idle");
    if (observe) await this.observe?.(session, false);
    return session;
  }
  override async latestTurn() {
    return {
      ...this.view("completed"),
      id: "turn_private",
      error: null,
      finalAnswer: this.answer,
    } as unknown as Awaited<ReturnType<AgentsAPI["latestTurn"]>>;
  }
  override async listArtifacts(): Promise<never> {
    throw new Error("Files from a private sandbox must not be copied.");
  }
  override async listDiagnostics(): Promise<never> {
    throw new Error("Provider diagnostics can hold code.");
  }
  override async listItems() {
    return {
      data: [
        {
          id: "item_1",
          type: "shell_call",
          status: "completed",
          turn_id: "turn_private",
          action: { command: `cat total.ts # ${MARKER}` },
          title: `cat ${MARKER}`,
          output: CODE,
        },
        {
          id: "item_2",
          type: "message",
          role: "assistant",
          status: "completed",
          turn_id: "turn_private",
          content: [{ type: "output_text", text: CODE }],
        },
      ],
      has_more: false,
    } as unknown as Awaited<ReturnType<AgentsAPI["listItems"]>>;
  }
  override async listTurns() {
    return { data: [], has_more: false };
  }
  override async cancel() {
    this.cancelled++;
    this.running = false;
    return undefined as never;
  }
  override async delete() {
    this.deleted++;
  }
}

test(
  "private repositories",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const url = new URL(process.env.LUX_TEST_DATABASE_URL!);
    assert.match(url.pathname, /^\/lux_test_/);
    const schema = `private_${randomUUID().replaceAll("-", "")}`;
    const admin = new Pool({ connectionString: url.href });
    await admin.query(`CREATE SCHEMA ${schema}`);
    url.searchParams.set("options", `-c search_path=${schema}`);
    const objects = new Map<string, Buffer>();
    const storage = createServer(async (request, response) => {
      const path = request.url!.split("?")[0]!;
      if (request.method === "PUT") {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        objects.set(path, Buffer.concat(chunks));
        return response.writeHead(200, { ETag: '"fixture"' }).end();
      }
      const body = objects.get(path);
      return body
        ? response.writeHead(200, { "content-length": body.length }).end(body)
        : response.writeHead(404).end();
    });
    await new Promise<void>((done) => storage.listen(0, "127.0.0.1", done));
    Object.assign(process.env, {
      DATABASE_URL: url.href,
      LUX_CSRF_SECRET: "synthetic-private-secret",
      LUX_RUNTIME: "hosted",
      NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "test",
      CLERK_SECRET_KEY: "test",
      CLERK_WEBHOOK_SIGNING_SECRET: "test",
      CRON_SECRET: "test",
      LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
      APP_ORIGIN: "https://lux.test",
      LUX_PRIVATE_REPOSITORIES: "on",
      GITHUB_APP_SLUG: "lux-test",
      GITHUB_APP_ID: "1234",
      GITHUB_APP_CLIENT_ID: "client-test",
      GITHUB_APP_CLIENT_SECRET: "secret-test",
      GITHUB_APP_WEBHOOK_SECRET: "webhook-test",
      GITHUB_APP_PRIVATE_KEY: generateKeyPairSync("rsa", {
        modulusLength: 2048,
      })
        .privateKey.export({ type: "pkcs8", format: "pem" })
        .toString(),
      AWS_ENDPOINT_URL_S3: `http://127.0.0.1:${(storage.address() as { port: number }).port}`,
      AWS_REGION: "us-east-1",
      AWS_ACCESS_KEY_ID: "local-fixture",
      AWS_SECRET_ACCESS_KEY: "local-fixture",
      S3_BUCKET: "lux-test",
    });
    const pool = new Pool({ connectionString: url.href });
    const github = privateGithub(
      gitArchive({ "src/total.ts": CODE, "README.md": "A shop.\n" }),
      COMMIT,
    );
    t.after(async () => {
      github.restore();
      storage.close();
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    });
    await migrate(pool);
    useAfterResponse(() => {});

    const connect = (store: PostgresStore, actor: string | null) =>
      store.query(
        `INSERT INTO lux_github_installations(owner,installation_id,account_login,github_user_id,access_box,connected_by)
         VALUES($1,$2,'acme',99,$3,$4) ON CONFLICT(owner,installation_id) DO UPDATE SET connected_by=$4`,
        [
          store.owner,
          INSTALLATION_ID,
          seal("user-token", `${store.owner}:${INSTALLATION_ID}:github:access`),
          actor,
        ],
      );
    const workspace = async (owner: string) => {
      const store = new PostgresStore(owner, pool);
      await store.query(
        "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
        [owner, seal("sk-test-never-real", `${owner}:openai`)],
      );
      return store;
    };
    const personal = async () => {
      const store = await workspace(`clerk:user_${randomUUID().slice(0, 8)}`);
      await connect(store, store.owner);
      return store;
    };
    const call = async (
      store: PostgresStore,
      path: string,
      body?: unknown,
      actor = store.owner,
      method = body ? "POST" : "GET",
    ) => {
      const response = await hostedAPI(
        new Request(`https://lux.test/api${path}`, {
          method,
          headers: {
            "content-type": "application/json",
            origin: "https://lux.test",
            "x-lux-csrf": csrf(store.owner),
            "x-lux-workspace": store.owner,
            "idempotency-key": randomUUID(),
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
        }),
        actor,
        undefined,
        store,
        { userId: actor.replace("clerk:", "") },
      );
      const result = await response.json();
      if (!response.ok) throw new Error(result.error ?? response.status);
      return result;
    };
    const setup = async (store: PostgresStore, changes: object = {}) => {
      const project: Project = await call(store, "/repositories/private", add);
      const { agent }: { agent: Agent } = await call(store, "/setup", {
        project: { origin: project.origin },
        reuseProject: true,
        agent: { maxCostCents: 500, model: MODEL, ...changes },
      });
      return { project, agent };
    };
    const ended = (run: Run) =>
      ["completed", "failed", "stopped", "blocked"].includes(run.state);
    const finish = async (
      store: PostgresStore,
      id: string,
      api: ReadingAPI,
    ) => {
      for (let check = 0; check < 6; check++) {
        await reconcileVanillaRun(store, id, api);
        const run = await store.get("run", id);
        if (ended(run)) return run;
      }
      return store.get("run", id);
    };
    const investigate = async (
      store: PostgresStore,
      agent: Agent,
      api = new ReadingAPI(),
      actor = store.owner,
    ) => {
      const { id } =
        actor === store.owner
          ? await enqueue(store, agent.id, false, undefined, "api")
          : await call(store, `/agents/${agent.id}/runs`, {}, actor);
      return { api, run: await finish(store, id, api) };
    };
    // No row and no stored file has the code.
    const assertCodeKeptApart = async (store: PostgresStore) => {
      const tables = await store.query(
        "SELECT table_name AS name FROM information_schema.tables WHERE table_schema=$1 AND table_type='BASE TABLE'",
        [schema],
      );
      for (const { name } of tables.rows) {
        const found = await store.query(
          `SELECT count(*)::int AS n FROM ${name} r WHERE r::text LIKE $1 OR r::text LIKE $2`,
          [
            `%${MARKER}%`,
            `%${Buffer.from(MARKER).toString("base64").slice(1, -2)}%`,
          ],
        );
        assert.equal(found.rows[0].n, 0, name);
      }
      for (const [path, body] of objects) assert(!body.includes(MARKER), path);
    };
    const lost = async (store: PostgresStore, project: Project) =>
      (await store.get("project", project.id)).privateRepository?.lost;

    await t.test("a run reads the code and keeps it apart", async () => {
      const store = await personal();
      assert.deepEqual(
        await call(
          store,
          `/repositories/private/branches?installationId=${INSTALLATION_ID}&repositoryId=${REPOSITORY_ID}`,
        ),
        {
          repository: "acme/secret",
          defaultBranch: "main",
          branches: ["main", "next"],
          more: false,
        },
      );
      const { project, agent } = await setup(store);
      assert.equal(project.origin, "https://github.com/acme/secret");
      assert.deepEqual(project.privateRepository, {});
      // The project's own access lists the branches from now on.
      const { branches } = await call(
        store,
        "/repositories/branches?repository=acme/secret",
      );
      assert.deepEqual(branches, ["main", "next"]);
      const webhook = randomUUID();
      await store.query(
        "INSERT INTO lux_webhooks(id,owner,kind,target_box,secret_box) VALUES($1,$2,'automation',$3,$4)",
        [
          webhook,
          store.owner,
          seal(
            "https://hooks.example/lux",
            `${store.owner}:webhook:${webhook}:target`,
          ),
          seal("signing-secret", `${store.owner}:webhook:${webhook}:secret`),
        ],
      );

      const { api, run } = await investigate(store, agent);
      assert.equal(run.state, "completed", run.error);
      assert.deepEqual(run.investigation, {
        repository: "acme/secret",
        branch: "main",
        commit: COMMIT,
        private: true,
      });
      assert.deepEqual(github.tokens.at(-1), {
        repository_ids: [REPOSITORY_ID],
        permissions: { contents: "read" },
      });
      assert.deepEqual(api.request!.environment.network, {
        access: "disabled",
      });
      assert.doesNotMatch(api.input, /git clone|one-repository|user-token/);
      assert.match(api.input, /\/workspace\/repository/);

      const [finding] = await store.forRun("finding", run.id);
      assert.equal(finding!.title, "The first item is free");
      assert.match(
        finding!.rootCause!,
        /The loop is wrong:\s+\[code removed\]$/,
      );
      assert.deepEqual(finding!.sourceCode, [
        {
          path: "src/total.ts",
          startLine: 3,
          endLine: 4,
          url: `https://github.com/acme/secret/blob/${COMMIT}/src/total.ts#L3-L4`,
        },
      ]);
      assert.deepEqual(await call(store, `/findings/${finding!.id}/code`), {
        excerpts: [{ url: finding!.sourceCode[0]!.url, text: QUOTE }],
      });

      // The log of a real provider session goes through the same function.
      await captureSessionTrace(store, run, api, await api.retrieve("", false));

      await assertCodeKeptApart(store);
      const evidence = await store.forRun("evidence", run.id);
      assert(
        evidence.some((item) => item.trace?.name === "shell call"),
        "the log still says what happened",
      );
      const exported = await hostedAPI(
        new Request(`https://lux.test/api/runs/${run.id}/export`),
        store.owner,
        undefined,
        store,
      );
      assert(!(await exported.text()).includes(MARKER));

      // An alert has the title, the file and a link.
      const sent: string[] = [];
      const send = (async (_url: string, init: { body: string }) => {
        sent.push(init.body);
        return { status: 200 };
      }) as unknown as Parameters<typeof deliverPendingWebhooks>[2];
      await store.query(
        "UPDATE lux_webhook_deliveries SET next_attempt_at=now() WHERE owner=$1",
        [store.owner],
      );
      await deliverPendingWebhooks(5, Date.now() + 20000, send);
      const alert = sent
        .map((body) => JSON.parse(body))
        .find((event) => event.finding);
      assert.equal(alert.finding.title, finding!.title);
      assert.match(alert.finding.surface, /src\/total\.ts$/);
      assert.match(alert.finding.actual, /Open this finding in Lux/);
      assert.equal(alert.finding.impact, undefined);
      assert.equal(alert.finding.suggestedFix, undefined);

      // An issue goes to the same repository or nowhere.
      const issue = `/findings/${finding!.id}/github-issue`;
      await assert.rejects(
        call(store, issue, { repository: "acme/public" }),
        /can only go to that repository/,
      );
      const draft = await call(store, issue, { repository: "acme/secret" });
      assert(!draft.body.includes(MARKER));

      // Fixes are not offered, and the project keeps its repository.
      await assert.rejects(
        call(
          store,
          `/projects/${project.id}/repairs`,
          { enabled: true, repository: "acme/public" },
          store.owner,
          "PUT",
        ),
        /not available for private repositories/,
      );
      await assert.rejects(
        call(
          store,
          `/projects/${project.id}`,
          { origin: "https://github.com/acme/other" },
          store.owner,
          "PATCH",
        ),
        /reads a private repository/,
      );

      // Another workspace, even one with the same connection, reads nothing.
      const other = await personal();
      await setup(other);
      await assert.rejects(
        call(other, `/findings/${finding!.id}/code`),
        /not found/i,
      );

      // The lines go with the run's evidence. The finding stays.
      const old = new Date(Date.now() - 31 * 86400000).toISOString();
      await store.query(
        "UPDATE lux_records SET data=data||jsonb_build_object('completedAt',$2::text) WHERE owner=$1 AND kind='run'",
        [store.owner, old],
      );
      const gone = await call(store, `/findings/${finding!.id}/code`);
      assert.deepEqual(gone.excerpts, []);
      assert.match(gone.unavailable, /deleted with the run's evidence/);
      await deleteExpiredEvidence();
      assert.equal(
        (
          await store.query("SELECT 1 FROM lux_private_code WHERE owner=$1", [
            store.owner,
          ])
        ).rowCount,
        0,
      );
      assert.equal((await store.forRun("finding", run.id)).length, 1);
    });

    await t.test("a second check reads the code the same way", async () => {
      const store = await personal();
      const { agent } = await setup(store);
      const { run } = await investigate(store, agent);
      const [finding] = await store.forRun("finding", run.id);
      const api = new ReadingAPI({
        status: "still_failing",
        expected: finding!.expected,
        actual: `The loop is the same: ${QUOTE}`,
        steps: "Read `src/total.ts`.",
        evidence: CODE,
        blockers: [],
      });
      const { id } = await enqueue(store, agent.id, false, finding!.id, "api");
      const check = await finish(store, id, api);
      assert.equal(check.fixResult?.status, "still_failing", check.error);
      assert.deepEqual(api.request!.environment.network, {
        access: "disabled",
      });
      const saved = await store.query(
        "SELECT 1 FROM lux_records WHERE owner=$1 AND data::text LIKE $2",
        [store.owner, `%${MARKER}%`],
      );
      assert.equal(saved.rowCount, 0);
    });

    // Failure cases: a run stopped after its agent finished loses the report;
    // that report saves the code in the finding or the run; it is saved after
    // access was lost; the sandbox stays.
    await t.test("a stopped run keeps its finished report", async () => {
      for (const revoked of [false, true]) {
        const store = await personal();
        const { project, agent } = await setup(store);
        const api = new ReadingAPI();
        api.running = true;
        const { id } = await enqueue(store, agent.id, false, undefined, "api");
        await reconcileVanillaRun(store, id, api);
        await reconcileVanillaRun(store, id, api);
        assert.equal((await store.get("run", id)).state, "running");
        if (revoked) await loseRepositoryAccess(store, project.id);
        else await command(store, id, "stop");
        const run = await finish(store, id, api);
        assert.equal(run.state, revoked ? "stopped" : "completed");
        assert.equal(api.deleted, 1);
        const findings = await store.forRun("finding", id);
        assert.equal(findings.length, revoked ? 0 : 1);
        assert.equal(!!run.vanillaResult, !revoked);
        if (!revoked)
          assert.deepEqual(
            (await call(store, `/findings/${findings[0]!.id}/code`)).excerpts,
            [{ url: findings[0]!.sourceCode![0]!.url, text: QUOTE }],
          );
        await assertCodeKeptApart(store);
      }
    });

    await t.test("a report that can't be read is not kept", async () => {
      const store = await personal();
      const { agent } = await setup(store);
      const { run } = await investigate(
        store,
        agent,
        new ReadingAPI(`I could not write the report. ${CODE}`),
      );
      assert(!JSON.stringify(run).includes(MARKER));
      assert.match(run.error!, /could not be saved/);
    });

    await t.test("only someone who can connect GitHub adds one", async () => {
      const admin = "clerk:user_admin";
      const store = await workspace(`workspace:${randomUUID()}`);
      await store.query(
        "INSERT INTO lux_workspaces(owner,name,owner_actor) VALUES($1,'Acme',$2)",
        [store.owner, "clerk:user_owner"],
      );
      const member = (role: string, actor = `clerk:user_${role}`) =>
        store.query(
          "INSERT INTO lux_workspace_members(id,owner,actor,role) VALUES($1,$2,$3,$4)",
          [randomUUID(), store.owner, actor, role],
        );
      for (const role of ["admin", "operator", "viewer"]) await member(role);
      await connect(store, admin);
      for (const role of ["operator", "viewer"]) {
        const actor = `clerk:user_${role}`;
        await assert.rejects(
          call(store, "/repositories/private", add, actor),
          /role does not permit/,
        );
        await assert.rejects(
          call(
            store,
            `/repositories/private/branches?installationId=${INSTALLATION_ID}&repositoryId=${REPOSITORY_ID}`,
            undefined,
            actor,
          ),
          /role does not permit/,
        );
      }
      const project = await call(store, "/repositories/private", add, admin);
      const { agent } = await call(
        store,
        "/setup",
        {
          project: { origin: project.origin },
          reuseProject: true,
          agent: { maxCostCents: 500, model: MODEL },
        },
        "clerk:user_operator",
      );
      const { run } = await investigate(
        store,
        agent,
        undefined,
        "clerk:user_operator",
      );
      const [finding] = await store.forRun("finding", run.id);
      const path = `/findings/${finding!.id}/code`;
      for (const role of ["admin", "operator", "viewer"]) {
        const { excerpts } = await call(
          store,
          path,
          undefined,
          `clerk:user_${role}`,
        );
        assert.equal(excerpts[0].text, QUOTE, role);
      }
      await assert.rejects(
        call(store, path, undefined, "clerk:user_stranger"),
        /do not have access/,
      );

      // The person who connected GitHub becomes an operator, or leaves.
      await store.query(
        "UPDATE lux_workspace_members SET role='operator' WHERE owner=$1 AND actor=$2",
        [store.owner, admin],
      );
      const stopped = await investigate(
        store,
        agent,
        undefined,
        "clerk:user_operator",
      );
      assert.equal(stopped.api.sessions, 0);
      assert.match(
        (await lost(store, project))!,
        /person who connected GitHub can no longer/,
      );
      await store.query(
        "UPDATE lux_workspace_members SET role='admin' WHERE owner=$1 AND actor=$2",
        [store.owner, admin],
      );
      await restoreRepositoryAccess(store, INSTALLATION_ID);
      assert.equal(await lost(store, project), undefined);
      await store.query(
        "UPDATE lux_workspace_members SET revoked_at=now() WHERE owner=$1 AND actor=$2",
        [store.owner, admin],
      );
      assert.equal(
        (await investigate(store, agent, undefined, "clerk:user_operator")).api
          .sessions,
        0,
      );
      const hidden = await call(store, path, undefined, "clerk:user_viewer");
      assert.deepEqual(hidden, {
        excerpts: [],
        unavailable: "Lux can no longer read this repository.",
      });
      // Another administrator connects it again.
      await member("admin", "clerk:user_second");
      await connect(store, "clerk:user_second");
      await restoreRepositoryAccess(store, INSTALLATION_ID);
      const { excerpts } = await call(
        store,
        path,
        undefined,
        "clerk:user_viewer",
      );
      assert.equal(excerpts[0].text, QUOTE);
    });

    await t.test("every way to lose access stops the work", async () => {
      const webhook = (type: string, payload: object) => () =>
        receiveGithubWebhook(
          new PostgresStore("__github__", pool),
          type,
          payload,
        );
      const installation = { id: INSTALLATION_ID };
      for (const [name, change, back] of [
        [
          "removed",
          webhook("installation_repositories", {
            action: "removed",
            installation,
            repositories_removed: [{ id: REPOSITORY_ID }],
          }),
        ],
        [
          "uninstalled",
          webhook("installation", { action: "deleted", installation }),
        ],
        [
          "suspended",
          webhook("installation", { action: "suspend", installation }),
        ],
        [
          "revoked",
          webhook("github_app_authorization", {
            action: "revoked",
            sender: { id: 99 },
          }),
        ],
        [
          "disconnected",
          async (store: PostgresStore) => {
            await disconnectInstallation(store, INSTALLATION_ID);
          },
        ],
        [
          "not for this person",
          async () => {
            github.userCanRead = false;
          },
          () => (github.userCanRead = true),
        ],
        [
          "not in the installation",
          async () => {
            github.included = false;
          },
          () => (github.included = true),
        ],
      ] as [
        string,
        (store: PostgresStore) => Promise<unknown>,
        (() => unknown)?,
      ][]) {
        const store = await personal();
        const { project, agent } = await setup(store, { intervalMinutes: 60 });
        const reading = new ReadingAPI();
        reading.running = true;
        const { id } = await enqueue(store, agent.id, false, undefined, "api");
        await reconcileVanillaRun(store, id, reading);
        assert.equal((await store.get("run", id)).state, "running", name);
        await change(store);
        // Without a message from GitHub, the next regular question finds out.
        await store.query(
          "UPDATE lux_private_repositories SET checked_at=now()-interval '6 minutes' WHERE owner=$1",
          [store.owner],
        );
        const run = await finish(store, id, reading);
        assert.equal(run.state, "stopped", name);
        assert.match(run.stopReason!, /no longer read/, name);
        assert.equal(reading.cancelled, 1, name);
        assert.equal(reading.deleted, 1, name);
        assert.equal((await store.forRun("finding", id)).length, 0, name);
        assert.match((await lost(store, project))!, /no longer read/, name);
        const quiet = await store.get("agent", agent.id);
        assert.equal(quiet.nextRunAt, undefined, name);
        assert.match(quiet.scheduleDisabledReason!, /no longer read/, name);
        const next = await investigate(store, agent);
        assert.equal(next.api.sessions, 0, name);
        assert.equal(next.run.state, "failed", name);
        back?.();
        // Adding it again, by a person who can read it, gives it back.
        await connect(store, store.owner);
        await call(store, "/repositories/private", add);
        assert.equal(await lost(store, project), undefined, name);
        assert.equal(
          (await investigate(store, agent)).run.state,
          "completed",
          name,
        );
      }
    });

    await t.test("access is asked for again before saving", async () => {
      const store = await personal();
      const { agent } = await setup(store);
      const api = new ReadingAPI();
      const { id } = await enqueue(store, agent.id, false, undefined, "api");
      await reconcileVanillaRun(store, id, api);
      github.userCanRead = false;
      const run = await finish(store, id, api);
      github.userCanRead = true;
      assert.equal(run.state, "stopped");
      assert.equal((await store.forRun("finding", id)).length, 0);
      assert(!JSON.stringify(run).includes("first item is free"));
    });

    await t.test("a link is not sent after access was lost", async () => {
      const store = await personal();
      const { project, agent } = await setup(store);
      const { run } = await investigate(store, agent);
      const [finding] = await store.forRun("finding", run.id);
      github.userCanRead = false;
      for (const service of ["linear", "jira"])
        await assert.rejects(
          call(store, `/findings/${finding!.id}/${service}`, {}),
          /no longer read/,
          service,
        );
      github.userCanRead = true;
      assert.match((await lost(store, project))!, /no longer read/);
    });

    await t.test("an outage changes nothing", async () => {
      const store = await personal();
      const { project, agent } = await setup(store);
      const api = new ReadingAPI();
      const { id } = await enqueue(store, agent.id, false, undefined, "api");
      github.down = true;
      await assert.rejects(reconcileVanillaRun(store, id, api));
      assert.equal((await store.get("run", id)).state, "queued");
      github.down = false;
      await reconcileVanillaRun(store, id, api);
      github.down = true;
      await assert.rejects(reconcileVanillaRun(store, id, api));
      assert.equal((await store.get("run", id)).state, "running");
      github.down = false;
      assert.equal((await finish(store, id, api)).state, "completed");
      assert.equal(api.sessions, 1);
      assert.equal(await lost(store, project), undefined);
    });

    await t.test("a rename is followed, a new owner is not", async () => {
      const store = await personal();
      const { project, agent } = await setup(store);
      github.name = "acme/renamed";
      const { run } = await investigate(store, agent);
      assert.equal(run.investigation!.repository, "acme/renamed");
      const renamed = await store.get("project", project.id);
      assert.equal(renamed.origin, "https://github.com/acme/renamed");
      assert.equal(renamed.name, "acme/renamed");

      github.name = "other/renamed";
      github.ownerId = 200;
      const moved = await investigate(store, agent);
      assert.equal(moved.api.sessions, 0);
      assert.match((await lost(store, project))!, /new owner on GitHub/);
      // Connecting GitHub again is not enough. Someone must add it again.
      await restoreRepositoryAccess(store, INSTALLATION_ID);
      assert.match((await lost(store, project))!, /new owner on GitHub/);
      const again = await call(store, "/repositories/private", add);
      assert.equal(again.id, project.id);
      assert.equal(again.origin, "https://github.com/other/renamed");
      github.name = "acme/secret";
      github.ownerId = 100;
    });

    await t.test("a public repository that turns private", async () => {
      const store = await personal();
      github.private = false;
      const { project, agent } = await call(store, "/setup", {
        project: { origin: "https://github.com/acme/secret" },
        agent: { maxCostCents: 500, model: MODEL },
      });
      await assert.rejects(
        call(store, "/repositories/private", add),
        /repository is public/,
      );
      const open = await store.get("project", project.id);
      assert.equal(open.privateRepository, undefined);
      assert.equal(await openPrivateRepository(store, project.id), undefined);

      github.private = true;
      github.tokens = [];
      const refused = await investigate(store, agent);
      assert.equal(refused.api.sessions, 0);
      assert.match(refused.run.error!, /If it is private, it must be added/);
      assert.deepEqual(github.tokens, [], "no token is used without asking");
      const added = await call(store, "/repositories/private", add);
      assert.equal(added.id, project.id);
      const { run } = await investigate(store, agent);
      assert.equal(run.state, "completed", run.error);
      assert.equal(run.investigation!.private, true);
    });

    await t.test("the switch, the connection and the model", async () => {
      const store = await personal();
      const { project, agent } = await setup(store);
      await assert.rejects(
        call(
          store,
          `/agents/${agent.id}`,
          { model: "gemini-4-argon" },
          store.owner,
          "PATCH",
        ),
        /Gemini models can't read private repositories/,
      );
      // Someone connected GitHub before Lux noted who it was.
      await connect(store, null);
      const unknown = await investigate(store, agent);
      assert.equal(unknown.api.sessions, 0);
      assert.match(unknown.run.error!, /Connect GitHub again/);
      assert.equal(await lost(store, project), undefined);
      await connect(store, store.owner);

      process.env.LUX_PRIVATE_REPOSITORIES = "";
      const settings = await call(store, "/deployments/github");
      assert.equal(settings.privateRepositories, false);
      await assert.rejects(
        call(store, "/repositories/private", add),
        /turned off on this server/,
      );
      const off = await investigate(store, agent);
      assert.equal(off.api.sessions, 0);
      assert.match(off.run.error!, /turned off on this server/);
      process.env.LUX_PRIVATE_REPOSITORIES = "on";
      assert.equal(
        (await call(store, "/deployments/github")).privateRepositories,
        true,
      );
    });

    await t.test("deleting the project deletes the code", async () => {
      const store = await personal();
      const { project, agent } = await setup(store);
      const { run } = await investigate(store, agent);
      const [finding] = await store.forRun("finding", run.id);
      for (const path of [`/agents/${agent.id}`, `/projects/${project.id}`])
        await call(store, path, undefined, store.owner, "DELETE");
      for (const table of ["lux_private_code", "lux_private_repositories"])
        assert.equal(
          (
            await store.query(`SELECT 1 FROM ${table} WHERE owner=$1`, [
              store.owner,
            ])
          ).rowCount,
          0,
          table,
        );
      const { excerpts } = await call(store, `/findings/${finding!.id}/code`);
      assert.deepEqual(excerpts, []);
    });
  },
);
