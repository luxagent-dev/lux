import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { WORKER_PROTOCOL } from "../src/worker-protocol.ts";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { Store } from "./sqlite-store.ts";
import { Runner } from "../src/runner.ts";
import {
  agentSchema,
  agentDraftSchema,
  projectSchema,
  redact,
  activityDetailsSchema,
} from "../src/domain.ts";
import { preflight } from "../src/preflight.ts";
import { PostgresStore, database } from "../src/postgres.ts";
import { migrate } from "../scripts/migrate.ts";
import { hostedAPI } from "../src/hosted-api.ts";
import { saveLogin, readLogin } from "../src/login-credentials.ts";
import { digest, unseal } from "../src/secrets.ts";
import { workerAPI } from "../src/worker-api.ts";
import {
  redactEvidence,
  redactRecord,
  redactToolResult,
} from "../src/finding-report.ts";

test(
  "login credentials stay encrypted, isolated, immutable during work, and worker-only",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async () => {
    const url = process.env.LUX_TEST_DATABASE_URL!;
    assert.match(new URL(url).pathname, /^\/lux_test_[a-z0-9_]+$/);
    process.env.DATABASE_URL = url;
    process.env.LUX_ENCRYPTION_KEY = randomBytes(32).toString("base64");
    const pool = database();
    await migrate(pool);
    const store = new PostgresStore(`login-${randomUUID()}`);
    const other = new PostgresStore(`other-${randomUUID()}`);
    const login = {
      username: "a",
      password: 'quoted-"<&-password',
    };
    try {
      const project = await store.insert(
        "project",
        projectSchema.parse({ origin: "https://example.test" }),
      );
      const api = (
        method: string,
        body?: unknown,
        scopes = ["credentials", "read"],
        owner = store.owner,
      ) =>
        hostedAPI(
          new Request(
            `https://lux.test/api/v1/projects/${project.id}/login-credentials`,
            {
              method,
              headers: { "content-type": "application/json" },
              body: body === undefined ? undefined : JSON.stringify(body),
            },
          ),
          owner,
          { id: "test", owner, scopes },
        );
      assert.deepEqual(await (await api("GET")).json(), { configured: false });
      await assert.rejects(
        () => api("PUT", login, ["write"]),
        /does not permit/,
      );
      await assert.rejects(
        () => api("DELETE", undefined, ["cleanup"]),
        /does not permit/,
      );
      await assert.rejects(
        () => api("PUT", login, undefined, other.owner),
        /not found/,
      );
      await assert.rejects(
        () => api("PUT", { ...login, password: "" }),
        /password/,
      );
      assert.deepEqual(await (await api("PUT", login)).json(), {
        configured: true,
      });
      assert.deepEqual(await (await api("GET")).json(), { configured: true });
      const cipher = (
        await store.query("SELECT value FROM lux_secrets WHERE owner=$1", [
          store.owner,
        ])
      ).rows[0].value;
      assert(!cipher.includes(login.password));
      assert.throws(() => unseal(cipher, `${other.owner}:${project.id}:login`));
      assert.deepEqual(await readLogin(store, project.id), login);
      assert.equal(await readLogin(other, project.id), undefined);
      await api("PUT", { ...login, password: "replacement-password" });
      assert.equal(
        (await readLogin(store, project.id))?.password,
        "replacement-password",
      );
      await api("PUT", login);
      const agent = await store.insert(
        "agent",
        agentSchema.parse({
          mode: "first",
          projectId: project.id,
          name: "Login",
          task: "Use {{login:username}} and {{login:password}}",
        }),
      );
      const runner = new Runner(store);
      const run = await runner.startRun(agent.id);
      assert(!JSON.stringify(run).includes(login.password));
      await assert.rejects(
        () => saveLogin(store, project.id, login),
        /Stop this project/,
      );
      const token = randomBytes(32).toString("hex");
      await store.query(
        "INSERT INTO lux_jobs(run_id,owner,token_hash,token_box,attempt_id,state,expires_at) VALUES($1,$2,$3,'unused',$4,'active',now()+interval '10 minutes')",
        [run.id, store.owner, digest(token), randomUUID()],
      );
      const rpc = (
        operation: string,
        args: unknown[],
        method = "get",
        auth = token,
      ) =>
        workerAPI(
          new Request("https://lux.test/api/worker/" + operation, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${auth}`,
            },
            body: JSON.stringify({
              runId: run.id,
              requestId: randomUUID(),
              method,
              args,
            }),
          }),
          operation,
        );
      await assert.rejects(
        () => rpc("bootstrap", [WORKER_PROTOCOL, "verify-fix-v1"]),
        /does not support login/,
      );
      await assert.rejects(
        () =>
          rpc(
            "bootstrap",
            [WORKER_PROTOCOL, "verify-fix-v1", "login-credentials-v1"],
            "get",
            "wrong",
          ),
        /authorization/,
      );
      const boot = await (
        await rpc("bootstrap", [
          WORKER_PROTOCOL,
          "verify-fix-v1",
          "login-credentials-v1",
        ])
      ).json();
      assert.deepEqual(boot.value.login, login);
      assert.deepEqual(boot.value.credentials, {});
      const coverage = (
        await (
          await rpc(
            "store",
            [
              "coverage",
              {
                runId: run.id,
                key: "a-coverage",
                description: "a",
                status: "planned",
                evidenceIds: [],
              },
            ],
            "insert",
          )
        ).json()
      ).value;
      assert.equal(coverage.runId, run.id);
      assert.equal(coverage.status, "planned");
      assert.equal(coverage.key, "a-coverage");
      assert.equal(coverage.description, "[redacted]");
      await rpc(
        "store",
        [
          "coverage",
          coverage.id,
          { status: "blocked", description: login.password },
        ],
        "update",
      );
      assert.equal(
        (await store.get("coverage", coverage.id)).status,
        "blocked",
      );
      await rpc("store", [run.id, "explore", "short-login"], "beginCall");
      await rpc(
        "store",
        [
          run.id,
          "explore",
          "short-login",
          { success: true, output: JSON.stringify(coverage) },
        ],
        "finishCall",
      );
      const result = JSON.parse(
        (await store.call(run.id, "explore", "short-login"))!.result!,
      );
      assert.equal(JSON.parse(result.output).id, coverage.id);
      assert.equal(JSON.parse(result.output).runId, run.id);
      await rpc("store", [run.id, `Echo ${login.password}`], "event");
      assert(
        !JSON.stringify(await store.forRun("event", run.id)).includes(
          login.password,
        ),
      );
      await rpc("failure", ["heartbeat"], "report");
      assert.equal((await store.get("run", run.id)).state, "blocked");
      assert.match(
        (await store.get("run", run.id)).error!,
        /failed during heartbeat/,
      );
      assert.match(
        (
          await store.query("SELECT error FROM lux_jobs WHERE run_id=$1", [
            run.id,
          ])
        ).rows[0]!.error,
        /failed during heartbeat/,
      );
      await store.update("run", run.id, { state: "stopped" });
      await assert.rejects(() => api("DELETE"), /Stop this project/);
      await store.query("UPDATE lux_jobs SET state='retired' WHERE run_id=$1", [
        run.id,
      ]);
      assert.deepEqual(await (await api("DELETE")).json(), {
        configured: false,
      });
      assert.equal(await readLogin(store, project.id), undefined);
    } finally {
      for (const table of [
        "lux_rpc",
        "lux_jobs",
        "lux_calls",
        "lux_secrets",
        "lux_records",
      ]) {
        if (table === "lux_rpc")
          await store.query(
            "DELETE FROM lux_rpc WHERE run_id IN (SELECT run_id FROM lux_jobs WHERE owner=$1)",
            [store.owner],
          );
        else
          await store.query(`DELETE FROM ${table} WHERE owner=$1`, [
            store.owner,
          ]);
      }
      await pool.end();
    }
  },
);

// Failure cases: resource rules or required cleanup block password submission;
// read-only login tasks bypass validation; preflight ignores saved credentials;
// passwords leave the project origin; resource writes bypass required cleanup.
test("saved login resolves only in login fields, keeps sessions, and redacts evidence", async (t) => {
  const directory = await mkdtemp("/tmp/lux-login-test-");
  const store = new Store(directory);
  const runner = new Runner(store);
  const login = {
    username: "dummy@example.test",
    password: 'quoted-"<& password',
  };
  const requests: {
    url: string;
    body: string;
    authorization: string | undefined;
  }[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    requests.push({
      url: req.url!,
      body,
      authorization: req.headers.authorization,
    });
    if (req.method === "POST") {
      const fields = req.headers["content-type"]?.includes("json")
        ? JSON.parse(body)
        : Object.fromEntries(new URLSearchParams(body));
      const success =
        fields.username === login.username &&
        fields.password === login.password;
      res.writeHead(success ? 200 : 401, {
        "set-cookie": "session=test; HttpOnly; Path=/",
      });
      res.end(JSON.stringify({ echo: fields.password, ok: success }));
    } else if (req.url === "/session") {
      res.end(
        req.headers.cookie?.includes("session=test")
          ? "Authenticated"
          : "Anonymous",
      );
    } else {
      res.setHeader("content-type", "text/html");
      res.end(
        '<form method="post" action="/login"><input name="username"><input name="password" type="password"><button>Login</button></form>',
      );
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;
  try {
    const project = store.insert(
      "project",
      projectSchema.parse({ origin, allowLocal: true }),
    );
    const agent = store.insert(
      "agent",
      agentSchema.parse({
        mode: "first",
        projectId: project.id,
        name: "Login",
        task: "Test login",
        rules: [
          { path: "/*", methods: ["GET"] },
          { path: "/login", methods: ["POST"], effect: "session" },
        ],
      }),
    );
    const run = await runner.startRun(agent.id);
    store.update("run", run.id, { state: "running" });
    run.state = "running";
    runner.executor.login = { projectId: project.id, ...login };
    const loginTask = "Sign in with {{login:username}} and {{login:password}}.";
    for (const rules of [
      [{ path: "/*", methods: ["GET"] }],
      [{ path: "/*", methods: ["GET"], effect: "session" }],
    ]) {
      for (const schema of [agentSchema, agentDraftSchema])
        assert.throws(
          () => schema.parse({ ...agent, task: loginTask, rules }),
          /POST/,
        );
    }
    const unrestricted = agentSchema.parse({
      ...agent,
      task: loginTask,
      rules: [],
      requireCleanup: true,
    });
    const loginOnly = agentSchema.parse({
      ...unrestricted,
      rules: [
        { path: "/*", methods: ["GET"] },
        { path: "/login", methods: ["POST"] },
      ],
    });
    store.update("agent", agent.id, unrestricted);
    const readiness = await preflight(
      store,
      agent.id,
      async (_project, names) => !names.includes("login"),
    );
    assert.equal(readiness.ready, false);
    assert.equal(
      readiness.checks.find((c) => c.label === "Credentials")?.status,
      "fail",
    );
    const invalid = { ...unrestricted, rules: agent.rules.slice(0, 1) };
    store.update("agent", agent.id, invalid);
    const scopeReadiness = await preflight(store, agent.id, async () => true);
    assert.equal(scopeReadiness.ready, false);
    assert.equal(
      scopeReadiness.checks.find((c) => c.label === "Login scope")?.status,
      "fail",
    );
    const beforeRuns = store.list("run").length;
    await assert.rejects(() => runner.startRun(agent.id), /POST/);
    assert.equal(store.list("run").length, beforeRuns);
    store.update("agent", agent.id, agent);
    const originalRules = run.snapshot.agent.rules;
    run.snapshot.agent.rules = unrestricted.rules;
    run.snapshot.agent.requireCleanup = true;
    const identity = runner.executor.identity(run, "http");
    assert.notEqual(
      runner.executor.resolve("{{secret:login-0}}", identity, run),
      login.password,
    );
    assert(![...identity.secrets.values()].includes(login.password));
    assert.throws(
      () => runner.executor.resolve("{{login:password}}", identity, run),
      /only as a complete/,
    );
    assert.throws(
      () =>
        runner.executor.resolve(
          "{{login:password}}",
          identity,
          {
            ...run,
            snapshot: { ...run.snapshot, project: { ...project, id: "other" } },
          },
          true,
        ),
      /No login/,
    );
    for (const rules of [unrestricted.rules, loginOnly.rules]) {
      run.snapshot.agent.rules = rules;
      for (const form of [false, true]) {
        const body = {
          username: "{{login:username}}",
          password: "{{login:password}}",
        };
        const evidence = await runner.executor.http(run, {
          identity: "http",
          url: origin + "/login",
          method: "POST",
          headers: {
            "Content-Type": form
              ? "application/x-www-form-urlencoded"
              : "application/json",
          },
          body: form
            ? new URLSearchParams(body).toString()
            : JSON.stringify(body),
        });
        assert.equal(evidence.observation.status, 200);
        assert.equal(
          evidence.action.body,
          form ? new URLSearchParams(body).toString() : JSON.stringify(body),
        );
        assert(!JSON.stringify(evidence).includes(login.password));
        assert(evidence.observation.body?.includes("[redacted]"));
      }
    }
    const beforeWrite = requests.length;
    await assert.rejects(
      () =>
        runner.executor.http(run, {
          identity: "http",
          url: origin + "/login",
          method: "POST",
          body: "{}",
        }),
      /Register disposable resource cleanup/,
    );
    await assert.rejects(
      () =>
        runner.executor.http(run, {
          identity: "http",
          url: origin.replace("127.0.0.1", "localhost") + "/login",
          method: "POST",
          body: JSON.stringify({ password: "{{login:password}}" }),
        }),
      /Outside scope|project origin/,
    );
    assert.equal(requests.length, beforeWrite);
    const browser = (action: string, args = {}) =>
      runner.executor.browserAction(run, {
        identity: "browser",
        action,
        ...args,
      });
    await browser("navigate", { url: origin });
    await browser("fill", {
      selector: "[name=username]",
      value: "{{login:username}}",
    });
    await browser("fill", {
      selector: "[name=password]",
      value: "{{login:password}}",
    });
    await browser("click", { selector: "button" });
    await browser("navigate", { url: origin + "/session" });
    const session = await browser("inspect");
    assert(session.observation.body?.includes("Authenticated"));
    await writeFile(
      "/tmp/lux-login-scope-contract.json",
      JSON.stringify(
        {
          command:
            "node --test --test-name-pattern='saved login resolves' test/login-credentials.test.ts",
          scope: unrestricted.rules,
          browserScope: loginOnly.rules,
          requireCleanup: true,
          login: "Saved credential references; synthetic account only",
          browserResult: session.observation.body,
          httpLoginStatus: 200,
          restrictedScopeRejected: true,
          missingCredentialsRejected: true,
          invalidSavedAgentRejected: true,
        },
        null,
        2,
      ),
    );
    run.snapshot.agent.rules = originalRules;
    run.snapshot.agent.requireCleanup = false;
    const page = runner.executor.identity(run, "browser").page!;
    await page.setContent(
      `<p>${login.password.replaceAll("&", "&amp;").replaceAll("<", "&lt;")}</p>`,
    );
    const original = page.screenshot.bind(page);
    let masked = false;
    t.mock.method(
      page,
      "screenshot",
      async (options: Parameters<typeof page.screenshot>[0]) => {
        for (const locator of options?.mask || [])
          if (await locator.count()) masked = true;
        return original(options);
      },
    );
    const shot = await browser("screenshot");
    assert(masked);
    assert(shot.observation.screenshot);
    assert(!JSON.stringify(store.list("evidence")).includes(login.password));
    assert(requests.every((request) => request.authorization === undefined));
    for (const url of [
      origin + "/" + encodeURIComponent(login.password),
      origin + "/" + encodeURIComponent(login.password).toLowerCase(),
      origin + "/?value=" + encodeURIComponent(login.password),
      origin + "/#" + encodeURIComponent(login.password),
      origin +
        "/" +
        encodeURIComponent(encodeURIComponent(login.password).toLowerCase()),
    ]) {
      const before = requests.length;
      await assert.rejects(
        () =>
          runner.executor.http(run, { identity: "http", method: "GET", url }),
        /must not be sent in a URL/,
      );
      await assert.rejects(
        () => browser("navigate", { url }),
        /must not be sent in a URL/,
      );
      assert.equal(requests.length, before);
    }
    await assert.rejects(
      () =>
        runner.executor.http(run, {
          identity: "http",
          method: "GET",
          url:
            origin +
            "/" +
            encodeURIComponent(login.password).toLowerCase() +
            "%",
        }),
      /valid URL encoding/,
    );
    for (const password of [
      "review%abpassword",
      "%ab",
      "Ab%3eZ",
      "literal%25ab",
    ]) {
      runner.executor.login.password = password;
      const encoded = encodeURIComponent(password);
      for (const path of [
        encoded,
        encoded.replace(/%[a-f0-9]{2}/gi, (escape) => escape.toLowerCase()),
        encodeURIComponent(encoded),
      ]) {
        const before = requests.length;
        const url = origin + "/" + path;
        await assert.rejects(
          () =>
            runner.executor.http(run, { identity: "http", method: "GET", url }),
          /must not be sent in a URL/,
        );
        await assert.rejects(
          () => browser("navigate", { url }),
          /must not be sent in a URL/,
        );
        assert.equal(requests.length, before);
      }
    }
    runner.executor.login.password = login.password;
    const originalUsername = login.username;
    login.username = "a";
    runner.executor.login.username = "a";
    const shortLoginEvidence = await runner.executor.http(run, {
      identity: "http",
      method: "GET",
      url: origin + "/api?page=1",
    });
    assert.equal(shortLoginEvidence.runId, run.id);
    assert.equal(shortLoginEvidence.phase, "explore");
    assert.equal(shortLoginEvidence.observation.status, 200);
    assert.equal(shortLoginEvidence.observation.url, origin + "/api?page=1");
    const formBody = new URLSearchParams({
      username: "{{login:username}}",
      password: "{{login:password}}",
    }).toString();
    const formLogin = await runner.executor.http(run, {
      identity: "short-login",
      method: "POST",
      url: origin + "/login",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: formBody,
    });
    assert.equal(formLogin.observation.status, 200);
    assert.equal(formLogin.action.body, formBody);
    assert.equal(formLogin.action.url, origin + "/login");
    const replay = await runner.executor.http(run, {
      identity: "short-login-replay",
      method: String(formLogin.action.method),
      url: String(formLogin.action.url),
      headers: formLogin.action.headers as Record<string, string>,
      body: String(formLogin.action.body),
    });
    assert.equal(replay.observation.status, 200);
    assert.notEqual(replay.contextId, formLogin.contextId);
    login.username = originalUsername;
    runner.executor.login.username = originalUsername;
    const requestsBefore = requests.length;
    store.update("run", run.id, { state: "cleaning" });
    const cleanupLogin = await runner.executor.http(
      {
        ...run,
        snapshot: {
          ...run.snapshot,
          agent: {
            ...run.snapshot.agent,
            rules: [
              {
                path: "/*",
                methods: ["GET", "POST"],
                purpose: "test",
                effect: "resource",
              },
            ],
          },
        },
      },
      {
        identity: "http",
        url: origin + "/login",
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          password: "{{login:password}}",
        }).toString(),
      },
      true,
    );
    assert.equal(cleanupLogin.observation.status, 401);
    assert.equal(requests.length, requestsBefore + 1);
    store.update("run", run.id, { state: "running" });
    await assert.rejects(
      () =>
        runner.executor.http(run, {
          identity: "http",
          url: origin + "/other",
          method: "POST",
          body: "{}",
        }),
      /Outside scope/,
    );
    assert.equal(
      redact({ password: "{{login:password}}" }).password,
      "{{login:password}}",
    );
    assert.equal(
      redact({ echo: encodeURIComponent(login.password) }, [login.password])
        .echo,
      "[redacted]",
    );
  } finally {
    await runner.executor.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("activity details redact text but preserve status and evidence identifiers", () => {
  const event = {
    runId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    message: "Test passed: private-value",
    details: {
      tool: "coverage",
      phase: "explore",
      outcome: "recorded",
      description: "private-value",
      coverageStatus: "passed",
      evidenceIds: ["aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"],
    },
  };
  const safe = redactRecord(event, ["a", "private-value"]);
  assert.equal(safe.details.description, "[redacted]");
  assert.equal(safe.details.coverageStatus, "passed");
  assert.deepEqual(safe.details.evidenceIds, event.details.evidenceIds);
  assert(!JSON.stringify(safe).includes("private-value"));
  const minimal = redactRecord(
    {
      details: {
        tool: "inspect_run",
        phase: "explore",
        outcome: "recorded",
        evidenceIds: [],
      },
    },
    ["a"],
  );
  // The worker transport encodes undefined values as null.
  activityDetailsSchema.parse(
    JSON.parse(
      JSON.stringify(minimal.details, (_key, value) =>
        value === undefined ? null : value,
      ),
    ),
  );
});

test("form fields and URL structure survive credential redaction", () => {
  const url = "https://example.test/api/login?page=1";
  const body = new URLSearchParams([
    ["username", "{{login:username}}"],
    ["password", "{{login:password}}"],
    ["tag", "one"],
    ["tag", "two"],
  ]).toString();
  const record = {
    action: {
      url,
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    },
    observation: { url, body: "a" },
  };
  const clean = redactEvidence(record, ["a"]);
  assert.deepEqual(clean.action, record.action);
  assert.equal(clean.observation.url, url);
  assert.equal(new URL(clean.observation.url).hostname, "example.test");
  assert.equal(clean.observation.body, "[redacted]");
  assert.deepEqual(redactEvidence(clean, ["a"]), clean);
  const cleanup = redactRecord({ url, verifyUrl: url, body }, ["a"]);
  assert.equal(cleanup.url, url);
  assert.equal(cleanup.verifyUrl, url);
  assert.equal(cleanup.body, body);
  const privateUrl =
    "https://example.test/users/a?password=private-value&opaque=private-value#private-value";
  const privateBody =
    "password=private-value&opaque=private-value&tag=one&tag=two";
  const hidden = redactEvidence(
    {
      action: { ...record.action, url: privateUrl, body: privateBody },
      observation: { url: privateUrl, body: "private-value" },
    },
    ["a", "private-value"],
  );
  for (const safeUrl of [hidden.action.url, hidden.observation.url]) {
    const parsed = new URL(safeUrl);
    assert.equal(parsed.hostname, "example.test");
    assert.equal(decodeURIComponent(parsed.pathname), "/users/[redacted]");
    assert(!decodeURIComponent(safeUrl).includes("private-value"));
  }
  const fields = new URLSearchParams(hidden.action.body);
  assert.equal(fields.get("password"), "[redacted]");
  assert.equal(fields.get("opaque"), "[redacted]");
  assert.deepEqual(fields.getAll("tag"), ["one", "two"]);
  assert.deepEqual(redactEvidence(hidden, ["a", "private-value"]), hidden);
});

test("credential redaction preserves system fields and login references", () => {
  const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const evidence = {
    id,
    runId: id,
    contextId: id,
    phase: "explore",
    kind: "browser",
    action: {
      action: "navigate",
      identity: "a",
      selector: "[name=password]",
      body: '{ "username": "{{login:username}}", "password": "{{login:password}}" }',
    },
    observation: { body: "a", controls: [{ id: "a", text: "a" }] },
  };
  const clean = redactEvidence(evidence, ["a"]);
  assert.equal(clean.id, id);
  assert.equal(clean.runId, id);
  assert.equal(clean.contextId, id);
  assert.deepEqual(clean.action, evidence.action);
  assert.equal(clean.observation.body, "[redacted]");
  assert.equal(clean.observation.controls[0]!.id, "[redacted]");
  assert.deepEqual(redactEvidence(clean, ["a"]), clean);
  const record = {
    state: "running",
    phase: "verify",
    candidateId: id,
    evidenceIds: [id],
    error: "a",
    assertion: { field: "status", operator: "equals", value: "a" },
  };
  const saved = redactRecord(record, ["a", "running"]);
  assert.equal(saved.state, "running");
  assert.equal(saved.candidateId, id);
  assert.deepEqual(saved.assertion, {
    field: "status",
    operator: "equals",
    value: "[redacted]",
  });
  const result = redactToolResult(
    {
      success: true,
      output: JSON.stringify({
        candidate: { ...record, id },
        evidence: [evidence],
        coverage: [],
      }),
    },
    ["a"],
  );
  assert(result && typeof result === "object" && "output" in result);
  const output = JSON.parse(String(result.output));
  assert.equal(output.candidate.id, id);
  assert.equal(output.evidence[0].id, id);
  assert.equal(output.evidence[0].observation.body, "[redacted]");
});
