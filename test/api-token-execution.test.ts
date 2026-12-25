// Failure cases: a selected API token is not sent to its host on a local
// worker; it is sent to a host it does not list; useCredentials:false or a
// custom Authorization header does not win; its value reaches saved evidence;
// a tool connection does not receive its token; a pair of tokens for one host,
// such as a client ID and secret, blocks the run or sends either one by itself; a project without local network access saves a local host; a hosted
// run selects a token it cannot use; an outdated worker receives tokens; the
// removed project token survives in the API or in stored data.
// Public API, real PostgreSQL, real worker broker over HTTP and real target
// servers. Only compute and the model provider are synthetic.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { database, PostgresStore } from "../src/postgres.ts";
import { hostedAPI, failure } from "../src/hosted-api.ts";
import { workerAPI } from "../src/worker-api.ts";
import { remoteConnection, remoteStore } from "../src/remote.ts";
import { unseal } from "../src/secrets.ts";
import { WORKER_PROTOCOL } from "../src/worker-protocol.ts";
import { Executor } from "../src/executor.ts";
import { AgentsAPI } from "../src/provider.ts";
import { schemas } from "../src/tools.ts";
import { projectSchema, type Run } from "../src/domain.ts";

type Seen = { host: string; path: string; authorization: string | null };

async function listen(
  handler: Parameters<typeof createServer>[1],
  host = "::",
) {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, host, resolve));
  const address = server.address();
  assert(address && typeof address === "object");
  return { server, port: address.port };
}

const header = (headers: IncomingHttpHeaders) =>
  typeof headers.authorization === "string" ? headers.authorization : null;

test(
  "API tokens are the only target token on hosted and local execution",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async (t) => {
    const previous = { ...process.env };
    const admin = new Pool({
      connectionString: process.env.LUX_TEST_DATABASE_URL,
    });
    const schema = `api_tokens_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE SCHEMA ${schema}`);
    const url = new URL(process.env.LUX_TEST_DATABASE_URL!);
    url.searchParams.set("options", `-c search_path=${schema}`);
    const seen: Seen[] = [];
    const target = await listen((req, res) => {
      seen.push({
        host: req.headers.host!.replace(/:\d+$/, ""),
        path: req.url!,
        authorization: header(req.headers),
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ authorization: header(req.headers) }));
    });
    const mcpAuthorizations: (string | null)[] = [];
    const mcp = await listen(async (req, res) => {
      mcpAuthorizations.push(header(req.headers));
      if (req.method !== "POST") {
        res.writeHead(405).end();
        return;
      }
      let body = "";
      for await (const chunk of req) body += chunk;
      const input = JSON.parse(body) as { id?: number; method: string };
      if (input.id === undefined) {
        res.writeHead(202).end();
        return;
      }
      const result =
        input.method === "initialize"
          ? {
              protocolVersion: "2025-03-26",
              capabilities: { tools: {} },
              serverInfo: { name: "logs", version: "1" },
            }
          : input.method === "tools/list"
            ? { tools: [{ name: "inspect", inputSchema: { type: "object" } }] }
            : { content: [{ type: "text", text: "Logs are ready" }] };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: input.id, result }));
    });
    // Evidence bodies go to object storage. Keep them in memory so the test
    // can check that no token value was saved there.
    const objects = new Map<string, Buffer>();
    const storage = await listen(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const key = req.url!.split("?")[0]!;
      if (req.method === "PUT") {
        objects.set(key, Buffer.concat(chunks));
        res.writeHead(200, { ETag: '"test"' }).end();
      } else if (req.method === "GET" && objects.has(key))
        res
          .writeHead(200, { "Content-Encoding": "gzip" })
          .end(objects.get(key));
      else res.writeHead(404).end();
    }, "127.0.0.1");
    const broker = await listen(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      let response: Response;
      try {
        response = await workerAPI(
          new Request(`http://127.0.0.1${req.url}`, {
            method: req.method,
            headers: req.headers as Record<string, string>,
            body: Buffer.concat(chunks),
          }),
          req.url!.split("/").at(-1)!,
          new AgentsAPI("unused"),
        );
      } catch (error) {
        response = failure(error);
      }
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(await response.text());
    }, "127.0.0.1");
    const origin = `http://127.0.0.1:${broker.port}`;
    Object.assign(process.env, {
      DATABASE_URL: url.toString(),
      APP_ORIGIN: origin,
      LUX_TEST_TRANSPORT: "1",
      LUX_RUNTIME: "local",
      LUX_LOCAL_INSTANCE: "lux-local-0123456789abcdef",
      LUX_WORKER_IMAGE: "b".repeat(64),
      LUX_WORKER_ORIGIN: "http://host.containers.internal:3100",
      LUX_WORKER_SECCOMP: "/tmp/chromium-seccomp.json",
      LUX_HOSTED_ANTHROPIC_API_KEY: "",
      LUX_MONTHLY_CENTS: "1000",
      LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
    });
    for (const name of [
      "LUX_CSRF_SECRET",
      "NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY",
      "CLERK_SECRET_KEY",
      "CLERK_WEBHOOK_SIGNING_SECRET",
      "CRON_SECRET",
    ])
      process.env[name] = "api-token-test";
    Object.assign(process.env, {
      S3_BUCKET: "lux-test",
      AWS_REGION: "us-east-1",
      AWS_ACCESS_KEY_ID: "local-test",
      AWS_SECRET_ACCESS_KEY: "local-test-only",
      AWS_ENDPOINT_URL_S3: `http://127.0.0.1:${storage.port}`,
    });
    const realFetch = globalThis.fetch;
    t.mock.method(
      globalThis,
      "fetch",
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const request = new Request(input, init);
        if (new URL(request.url).origin === origin)
          return realFetch(input, init);
        if (
          request.method === "GET" &&
          /^https:\/\/api\.openai\.com\/v1\/models(?:\/|$)/.test(request.url)
        )
          return Response.json({
            id: request.url.split("/").at(-1),
            object: "model",
          });
        throw new Error(
          `Unexpected external request: ${request.method} ${request.url}`,
        );
      },
    );
    const pool = database();
    const store = new PostgresStore(`clerk:api-tokens-${randomUUID()}`);
    const access = {
      id: "api-token-test",
      owner: store.owner,
      scopes: ["read", "write", "run", "credentials", "cleanup"],
    };
    const call = async (path: string, method = "GET", body?: unknown) => {
      try {
        const response = await hostedAPI(
          new Request(`${origin}/api/v1${path}`, {
            method,
            headers: { "content-type": "application/json" },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          }),
          store.owner,
          access,
        );
        return {
          status: response.status,
          body: await response.json().catch(() => null),
        };
      } catch (error) {
        const response = failure(error);
        return { status: response.status, body: await response.json() };
      }
    };
    const ok = async (path: string, method = "GET", body?: unknown) => {
      const response = await call(path, method, body);
      assert(response.status < 300, JSON.stringify(response));
      return response.body;
    };
    const refused = async (
      path: string,
      method: string,
      body: unknown,
      message: RegExp,
    ) => {
      const response = await call(path, method, body);
      assert(response.status >= 400, JSON.stringify(response));
      assert.match(JSON.stringify(response.body), message);
    };
    const receipt: Record<string, unknown> = {
      transport: "public API and worker broker over HTTP",
      database: "PostgreSQL",
      compute: "synthetic",
    };
    let executor: Executor | undefined;
    try {
      await migrate(pool);
      await ok("/account/openai-key", "PUT", { apiKey: "sk-api-token-test" });
      const site = `http://localhost:${target.port}`;
      const other = `http://127.0.0.1:${target.port}`;
      const project = await ok("/projects", "POST", {
        origin: site,
        allowLocal: true,
        mcps: [
          {
            name: "logs",
            url: `http://localhost:${mcp.port}/mcp`,
            apiToken: "Logs",
            tools: ["inspect"],
            readOnlyTools: ["inspect"],
          },
        ],
      });
      assert.equal(project.credentialEnv, undefined);
      assert.equal(project.mcps[0].apiToken, "Logs");
      assert.equal(project.mcps[0].credentialEnv, undefined);

      // Saving: local hosts need a project with local network access.
      const publicProject = await ok("/projects", "POST", {
        origin: "https://example.com",
      });
      await refused(
        `/projects/${publicProject.id}/api-tokens`,
        "PUT",
        { name: "Local", value: "local-value", hosts: ["localhost"] },
        /local network access/,
      );
      await refused(
        `/projects/${project.id}/api-tokens`,
        "PUT",
        { name: "Numeric", value: "numeric-value", hosts: ["127.1"] },
        /hostname/i,
      );
      for (const [name, value] of [
        ["Target", "target-secret-value"],
        ["Logs", "logs-secret-value"],
        ["Second", "second-secret-value"],
      ])
        await ok(`/projects/${project.id}/api-tokens`, "PUT", {
          name,
          value,
          hosts: ["localhost"],
        });
      // The removed project token has no API left.
      await refused(
        `/projects/${project.id}/credentials`,
        "PUT",
        { name: "LUX_TARGET_SITE", value: "site-value" },
        /not configured/,
      );
      receipt.localHostsNeedLocalProject = true;

      // An API can need two tokens for one host, such as a client ID and a
      // client secret. Selecting both does not block the run.
      const agent = await ok("/agents", "POST", {
        projectId: project.id,
        name: "Token checks",
        task: "Check the API with the saved token.",
        execution: "local_worker",
        additionalOrigins: [other],
        apiCredentials: ["Target", "Second"],
        mcpTools: ["logs/inspect"],
        maxMinutes: 5,
        maxActions: 20,
        maxCostCents: 100,
      });
      const preflight = await ok(`/agents/${agent.id}/preflight`, "POST", {});
      assert.doesNotMatch(JSON.stringify(preflight), /both list|Select one/);
      receipt.pairedTokensAdmitted = true;

      // A tool connection needs its token to list the connection host.
      await ok(`/projects/${project.id}/api-tokens`, "PUT", {
        name: "Logs",
        value: "logs-secret-value",
        hosts: ["example.com"],
      });
      await ok(`/agents/${agent.id}`, "PUT", {
        ...agent,
        apiCredentials: ["Target"],
      });
      await refused(
        `/agents/${agent.id}/runs`,
        "POST",
        {},
        /Logs.*does not list localhost/,
      );
      await ok(`/projects/${project.id}/api-tokens`, "PUT", {
        name: "Logs",
        value: "logs-secret-value",
        hosts: ["localhost"],
      });

      // A hosted run cannot use a token that only lists local hosts.
      await ok(`/agents/${agent.id}`, "PUT", {
        ...agent,
        apiCredentials: ["Target"],
        execution: "openai_hosted",
        mcpTools: [],
      });
      await refused(
        `/agents/${agent.id}/runs`,
        "POST",
        {},
        /Target.*Local worker/,
      );
      receipt.hostedLocalOnlyTokenRefused = true;

      // Local workers now accept API tokens.
      await ok(`/agents/${agent.id}`, "PUT", {
        ...agent,
        apiCredentials: ["Target"],
      });
      const run: Run = await ok(`/agents/${agent.id}/runs`, "POST", {});
      assert.equal(run.execution, "local_worker");
      const job = (
        await pool.query("SELECT * FROM lux_jobs WHERE run_id=$1", [run.id])
      ).rows[0]!;
      await pool.query(
        "UPDATE lux_jobs SET state='active',machine_id='test-machine',started_at=now() WHERE run_id=$1",
        [run.id],
      );
      const rpc = remoteConnection(
        origin,
        run.id,
        unseal(job.token_box, run.id),
      );
      const capabilities = [
        WORKER_PROTOCOL,
        "verify-fix-v1",
        "login-credentials-v1",
        "continue-run-v1",
        "software-computer-v1",
        "repair-v1",
      ];
      await assert.rejects(
        () => rpc("bootstrap", "get", capabilities),
        /does not support API tokens/,
      );
      await store.update("run", run.id, { state: "queued", error: undefined });
      const boot = await rpc<{
        run: Run;
        credentials: Record<string, string>;
        apiTokens: { name: string; hosts: string[]; value: string }[];
      }>("bootstrap", "get", [...capabilities, "api-tokens-v1"]);
      assert.deepEqual(boot.credentials, {});
      assert.deepEqual(
        boot.apiTokens.map(({ name, hosts, value }) => ({
          name,
          hosts,
          value,
        })),
        [
          { name: "Logs", hosts: ["localhost"], value: "logs-secret-value" },
          {
            name: "Target",
            hosts: ["localhost"],
            value: "target-secret-value",
          },
        ],
      );
      receipt.outdatedWorkerRefused = true;

      // The worker's executor adds each token only for the hosts it lists.
      executor = new Executor(remoteStore(rpc));
      executor.useRunAccess(boot.run.snapshot.project.id, {
        apiTokens: boot.apiTokens,
      });
      await store.update("run", run.id, { state: "running" });
      const running = await store.get("run", run.id);
      const http = (address: string, extra: object = {}) =>
        executor!.http(
          running,
          schemas.http_request.parse({
            url: address,
            method: "GET",
            identity: "api",
            ...extra,
          }),
        );
      const listed = await http(`${site}/listed`);
      assert.equal(seen.at(-1)!.authorization, "Bearer target-secret-value");
      assert(!JSON.stringify(listed).includes("target-secret-value"));
      await http(`${other}/unlisted`);
      assert.equal(seen.at(-1)!.authorization, null);
      await http(`${site}/anonymous`, { useCredentials: false });
      assert.equal(seen.at(-1)!.authorization, null);
      await http(`${site}/custom`, {
        headers: { Authorization: "Bearer invalid-value" },
      });
      assert.equal(seen.at(-1)!.authorization, "Bearer invalid-value");
      // With two selected tokens for one host, Lux cannot tell which one the
      // request needs, so it sends neither.
      executor.useRunAccess(boot.run.snapshot.project.id, {
        apiTokens: [
          ...boot.apiTokens,
          {
            name: "Second",
            hosts: ["localhost"],
            value: "second-secret-value",
          },
        ],
      });
      await executor.http(
        {
          ...running,
          snapshot: {
            ...running.snapshot,
            agent: {
              ...running.snapshot.agent,
              apiCredentials: ["Target", "Second"],
            },
          },
        },
        schemas.http_request.parse({
          url: `${site}/paired`,
          method: "GET",
          identity: "api",
        }),
      );
      assert.equal(seen.at(-1)!.path, "/paired");
      assert.equal(seen.at(-1)!.authorization, null);
      executor.useRunAccess(boot.run.snapshot.project.id, {
        apiTokens: boot.apiTokens,
      });
      receipt.pairedTokensNotGuessed = true;
      const saved = await pool.query(
        "SELECT data::text FROM lux_records WHERE owner=$1 AND kind IN ('evidence','event','run')",
        [store.owner],
      );
      assert(objects.size > 0);
      for (const text of [
        ...saved.rows.map((row) => row.data as string),
        // Operations records hold only times and health, not run evidence.
        ...[...objects]
          .filter(([key]) => !key.includes("/__operations__/"))
          .map(([, body]) => gunzipSync(body).toString()),
      ])
        assert(
          !text.includes("target-secret-value") &&
            !text.includes("logs-secret-value"),
        );
      receipt.requests = seen.map(({ host, path, authorization }) => ({
        host,
        path,
        authorization: authorization?.replace(/secret-value$/, "…") ?? null,
      }));

      // A tool connection receives its own token, without selection.
      const result = await executor.mcp(running, {
        connection: "logs",
        tool: "inspect",
      });
      assert(result.observation.body?.includes("Logs are ready"));
      assert(mcpAuthorizations.length > 0);
      assert(
        mcpAuthorizations.every(
          (value) => value === "Bearer logs-secret-value",
        ),
      );
      receipt.connectionToken = true;

      // A project from before connection names had to differ. Only an agent
      // that uses both connections is refused, before its run is saved.
      const shared = { name: "docs", readOnlyTools: [] };
      await store.update("project", publicProject.id, {
        mcps: [
          { ...shared, url: "https://one.example.com/mcp", tools: ["find"] },
          { ...shared, url: "https://two.example.com/mcp", tools: ["find"] },
        ],
      });
      for (const [name, mcpTools] of [
        ["Uses both", ["docs/find"]],
        ["Uses neither", []],
      ] as const) {
        const hosted = await ok("/agents", "POST", {
          projectId: publicProject.id,
          name,
          task: "Check the page.",
          execution: "openai_hosted",
          mcpTools,
          maxCostCents: 100,
        });
        const { checks } = await ok(
          `/agents/${hosted.id}/preflight`,
          "POST",
          {},
        );
        const connection = checks.find(
          (check: { label: string }) => check.label === "Tool connections",
        );
        assert.equal(connection?.status, mcpTools.length ? "fail" : undefined);
        const started = await call(`/agents/${hosted.id}/runs`, "POST", {});
        if (mcpTools.length) {
          assert.equal(started.status, 409, JSON.stringify(started));
          assert.match(started.body.error, /two tool connections named "docs"/);
        } else assert.equal(started.status, 201, JSON.stringify(started));
        assert.equal(
          (await store.listRuns({ agentId: hosted.id })).length,
          mcpTools.length ? 0 : 1,
        );
      }
      receipt.sharedConnectionNames = true;

      // Data saved for the removed project token is deleted on migration.
      await store.query(
        "INSERT INTO lux_secrets(owner,project_id,name,value) VALUES($1,$2,'LUX_TARGET_OLD','sealed')",
        [store.owner, project.id],
      );
      await store.query(
        `UPDATE lux_records SET data=data || '{"credentialEnv":"LUX_TARGET_OLD"}'::jsonb
           || jsonb_build_object('mcps', jsonb_build_array(data->'mcps'->0 || '{"credentialEnv":"LUX_TARGET_OLD"}'::jsonb))
         WHERE owner=$1 AND kind='project' AND id=$2`,
        [store.owner, project.id],
      );
      await pool.query(
        await readFile("migrations/073_api_tokens_only.sql", "utf8"),
      );
      assert.deepEqual(
        (
          await store.query(
            "SELECT name FROM lux_secrets WHERE owner=$1 ORDER BY name",
            [store.owner],
          )
        ).rows.map((row) => row.name),
        ["api:Logs", "api:Second", "api:Target"],
      );
      const migrated = await store.get("project", project.id);
      assert(!("credentialEnv" in migrated));
      assert(!("credentialEnv" in migrated.mcps[0]!));
      assert.equal(migrated.mcps[0]!.apiToken, "Logs");
      receipt.migrationRemovesProjectTokens = true;

      await mkdir("test-results/api-token-execution", { recursive: true });
      await writeFile(
        "test-results/api-token-execution/receipt.json",
        JSON.stringify({ passed: true, ...receipt }, null, 2),
      );
    } finally {
      await executor?.close();
      for (const { server } of [target, mcp, storage, broker])
        await new Promise<void>((resolve) => server.close(() => resolve()));
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
      process.env = previous;
    }
  },
);

test("hosted sessions route API tokens through the browser and tool connections", async () => {
  const api = new AgentsAPI("unused");
  const logsConnection = {
    name: "logs",
    url: "https://logs.example.com/mcp",
    apiToken: "Logs",
    tools: ["inspect"],
    readOnlyTools: ["inspect"],
  };
  const token = {
    name: "Logs",
    hosts: ["logs.example.com"],
    value: "logs-secret-value",
  };
  const request = (
    access: NonNullable<Parameters<AgentsAPI["vanillaRequest"]>[6]>,
  ) =>
    api.vanillaRequest(
      "Check the API.",
      "run",
      "attempt",
      undefined,
      undefined,
      undefined,
      access,
    );
  const access = {
    credentials: {},
    connectionTokens: new Map([[logsConnection, token]]),
    mcps: [logsConnection],
    mcpTools: ["logs/inspect"],
    browser: {
      origin: "https://lux.test",
      runId: "run",
      token: "browser-token",
      apiTokens: [
        {
          name: "Target",
          hosts: ["api.example.com"],
          variable: "LUX_TARGET_API_0123456789ABCDEF",
        },
      ],
    },
  };
  const session = request(access);
  const tools = session.agent.tools as {
    type: string;
    server_label: string;
    transport: { authorization?: string; env_vars?: string[] };
  }[];
  const browser = tools.find((tool) => tool.server_label === "lux_browser")!;
  assert(browser.transport.env_vars!.includes("LUX_API_TOKENS"));
  assert(
    browser.transport.env_vars!.includes("LUX_TARGET_API_0123456789ABCDEF"),
  );
  assert.deepEqual(
    JSON.parse(
      (session.environment.env as Record<string, string>).LUX_API_TOKENS!,
    ),
    [
      {
        name: "Target",
        hosts: ["api.example.com"],
        variable: "LUX_TARGET_API_0123456789ABCDEF",
      },
    ],
  );
  const logs = tools.find((tool) => tool.server_label === "logs")!;
  assert.equal(logs.transport.authorization, "Bearer logs-secret-value");
  assert(!JSON.stringify(session.environment).includes("logs-secret-value"));

  const otherConnection = {
    ...logsConnection,
    url: "https://other.example.com/mcp",
  };
  for (const connectionTokens of [
    access.connectionTokens,
    new Map([[otherConnection, token]]),
  ]) {
    const other = request({
      ...access,
      mcps: [otherConnection],
      connectionTokens,
    }).agent.tools[1];
    assert(other?.type === "mcp" && other.transport?.type === "http");
    assert.equal(other.transport.authorization, undefined);
  }

  const mcps = [logsConnection, { ...otherConnection, apiToken: undefined }];
  const duplicateMessage = /Use each MCP connection name once/;
  assert.throws(
    () => projectSchema.parse({ origin: logsConnection.url, mcps }),
    duplicateMessage,
  );
  // Only connections the agent uses must have different names.
  assert.throws(
    () => request({ ...access, mcps }),
    /two tool connections named "logs"/,
  );
  const unused = { ...otherConnection, tools: ["purge"], readOnlyTools: [] };
  const labels = request({ ...access, mcps: [logsConnection, unused] })
    .agent.tools.filter((tool) => tool.type === "mcp")
    .map((tool) => tool.server_label);
  assert.equal(labels.filter((label) => label === "logs").length, 1);
});
