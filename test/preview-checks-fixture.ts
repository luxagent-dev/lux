import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performanceDatabase } from "./performance-database.ts";
import { createLux } from "./local-server.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import type { Run } from "../src/domain.ts";
import { PostgresStore } from "../src/postgres.ts";
import { csrf, failure, hostedAPI } from "../src/hosted-api.ts";
import { createWorkspaceAutomation } from "../src/service-accounts.ts";
import { useAfterResponse } from "../src/after-response.ts";
import { seal } from "../src/secrets.ts";
import {
  receiveGithubWebhook,
  verifyGithubWebhook,
} from "../src/github-deployments.ts";
import { advancePreviewChecks } from "../src/preview-checks.ts";
import { dispatchVanilla } from "../src/vanilla.ts";
import { nativeBrowserToken } from "../src/native-browser-access.ts";
import { workerAPI } from "../src/worker-api.ts";
import { Executor } from "../src/executor.ts";
import { GET as checkPicture } from "../app/api/check-picture/[run]/[evidence]/[signature]/route.ts";
import { shop } from "./preview-checks-shop.ts";

// Production handlers, scheduler steps, and dashboard on real PostgreSQL.
// GitHub, the model provider, object storage, and sign-in are local stand-ins.
export const REPOSITORY = { id: 34, full_name: "acme/shop" };
const INSTALLATION = 12;

export type Pull = {
  number: number;
  title: string;
  body: string;
  sha: string;
  state: "open" | "closed";
  fork?: boolean;
  files: {
    filename: string;
    status: string;
    additions: number;
    deletions: number;
    patch?: string;
  }[];
};
export const commitId = (seed: string) =>
  createHmac("sha1", "commit").update(seed).digest("hex");

export async function previewChecksFixture() {
  const database = await performanceDatabase();
  const directory = await mkdtemp(join(tmpdir(), "lux-preview-checks-"));
  const objects = new Map<string, Buffer>();
  const s3 = createServer(async (req, res) => {
    const key = (req.url || "").split("?")[0]!;
    if (req.method === "PUT") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      objects.set(key, Buffer.concat(chunks));
      return res.end();
    }
    const value = objects.get(key);
    if (!value) {
      res.writeHead(404, { "content-type": "application/xml" });
      return res.end("<Error><Code>NoSuchKey</Code></Error>");
    }
    res.writeHead(200, { "content-length": String(value.length) });
    res.end(value);
  });
  await new Promise<void>((done) => s3.listen(0, "127.0.0.1", done));
  Object.assign(process.env, {
    DATABASE_URL: database.url,
    OPENAI_API_KEY: "offline-synthetic",
    LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
    LUX_CSRF_SECRET: randomBytes(32).toString("hex"),
    NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "test",
    CLERK_SECRET_KEY: "test",
    CLERK_WEBHOOK_SIGNING_SECRET: "test",
    CRON_SECRET: "test",
    S3_BUCKET: "fixture",
    AWS_REGION: "us-east-1",
    AWS_ACCESS_KEY_ID: "synthetic",
    AWS_SECRET_ACCESS_KEY: "synthetic",
    AWS_ENDPOINT_URL_S3: `http://127.0.0.1:${(s3.address() as { port: number }).port}`,
    GITHUB_APP_SLUG: "lux-test",
    GITHUB_APP_ID: "1",
    GITHUB_APP_CLIENT_ID: "synthetic",
    GITHUB_APP_CLIENT_SECRET: "synthetic",
    GITHUB_APP_PRIVATE_KEY: "synthetic",
    GITHUB_APP_WEBHOOK_SECRET: "synthetic-webhook",
  });
  delete process.env.LUX_HOSTED_ANTHROPIC_API_KEY;

  const github = {
    pulls: new Map<number, Pull>(),
    comments: [] as {
      id: number;
      number: number;
      body: string;
      user: { login: string };
      writes: number;
    }[],
    calls: [] as string[],
    down: false,
    denyComments: false,
    loseNextComment: false,
  };
  const githubReply = async (request: Request) => {
    const url = new URL(request.url);
    const call = `${request.method} ${url.pathname}`;
    github.calls.push(call);
    if (github.down) return Response.json({}, { status: 503 });
    if (call === "GET /user") return Response.json({ login: "maya" });
    if (url.pathname === `/user/installations/${INSTALLATION}/repositories`)
      return Response.json({ total_count: 1, repositories: [REPOSITORY] });
    const root = `/repos/${REPOSITORY.full_name}`;
    if (call === `GET ${root}`) return Response.json(REPOSITORY);
    const commit = url.pathname.match(/\/commits\/([a-f0-9]{40})\/pulls$/)?.[1];
    if (commit)
      return Response.json(
        [...github.pulls.values()]
          .filter((pull) =>
            [pull.sha, ...(history.get(pull.number) || [])].includes(commit),
          )
          .map((pull) => ({
            number: pull.number,
            title: pull.title,
            body: pull.body,
            state: pull.state,
            head: {
              sha: pull.sha,
              repo: { id: pull.fork ? 99 : REPOSITORY.id },
            },
            base: { repo: { id: REPOSITORY.id } },
          })),
      );
    const files = url.pathname.match(/\/pulls\/(\d+)\/files$/)?.[1];
    if (files) return Response.json(github.pulls.get(Number(files))!.files);
    const listed = url.pathname.match(/\/issues\/(\d+)\/comments$/)?.[1];
    if (listed && request.method === "GET")
      return Response.json(
        github.comments.filter((item) => item.number === Number(listed)),
      );
    if (github.denyComments) return Response.json({}, { status: 403 });
    const saved = (id: number) =>
      Response.json({
        id,
        html_url: `https://github.com/${REPOSITORY.full_name}/pull/1#issuecomment-${id}`,
      });
    if (listed && request.method === "POST") {
      const id = github.comments.length + 1000;
      github.comments.push({
        id,
        number: Number(listed),
        body: ((await request.json()) as { body: string }).body,
        user: { login: "maya" },
        writes: 1,
      });
      if (github.loseNextComment) {
        github.loseNextComment = false;
        throw new TypeError("Synthetic lost response.");
      }
      return saved(id);
    }
    const edited = url.pathname.match(/\/issues\/comments\/(\d+)$/)?.[1];
    if (edited && request.method === "PATCH") {
      const comment = github.comments.find(
        (item) => item.id === Number(edited),
      )!;
      comment.body = ((await request.json()) as { body: string }).body;
      comment.writes++;
      return saved(comment.id);
    }
    throw new Error(`Unexpected GitHub request: ${call}`);
  };
  const history = new Map<number, string[]>();

  // One managed agent session per run. A test finishes it with a report.
  const sessions = new Map<
    string,
    {
      request: Record<string, any>;
      status: string;
      createdAt: number;
      answer?: string;
    }
  >();
  const usage = {
    input_tokens: 18000,
    input_tokens_details: { cached_tokens: 9000 },
    output_tokens: 2100,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: 20100,
  };
  const providerReply = async (request: Request) => {
    const path = new URL(request.url).pathname;
    if (path.startsWith("/v1/models"))
      return Response.json({ id: "gpt-6.2-sol", object: "model" });
    const view = (id: string) => ({
      id,
      status: sessions.get(id)!.status,
      usage: sessions.get(id)!.answer ? usage : null,
      metadata: sessions.get(id)!.request.metadata,
      created_at: sessions.get(id)!.createdAt,
    });
    if (path === "/v1/agents/sessions") {
      if (request.method === "GET")
        return Response.json({
          data: [...sessions.keys()].map(view),
          has_more: false,
        });
      const id = `session-${randomUUID()}`;
      sessions.set(id, {
        request: (await request.json()) as Record<string, any>,
        status: "running",
        createdAt: Math.floor(Date.now() / 1000),
      });
      return Response.json(view(id));
    }
    const id = path.split("/")[4]!;
    const session = sessions.get(id);
    if (!session)
      return Response.json({ error: { message: "Gone" } }, { status: 404 });
    if (path.endsWith("/events") && request.method === "POST") {
      session.status = "idle";
      return Response.json({});
    }
    if (path.endsWith("/turns"))
      return Response.json({
        data: session.answer
          ? [
              {
                id: `turn-${id}`,
                status: "completed",
                created_at: session.createdAt,
                completed_at: Math.floor(Date.now() / 1000),
                usage,
              },
            ]
          : [],
        has_more: false,
      });
    if (path.endsWith("/items"))
      return Response.json({
        data: session.answer
          ? [
              {
                id: `message-${id}`,
                type: "message",
                role: "assistant",
                phase: "final_answer",
                turn_id: `turn-${id}`,
                content: [{ type: "output_text", text: session.answer }],
              },
            ]
          : [],
        has_more: false,
      });
    if (path === `/v1/agents/sessions/${id}`) {
      if (request.method === "DELETE") {
        sessions.delete(id);
        return Response.json({ id, deleted: true });
      }
      return Response.json(view(id));
    }
    return Response.json({ data: [], has_more: false });
  };

  const transport = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const { hostname } = new URL(request.url);
    if (hostname === "api.github.com") return githubReply(request);
    if (hostname === "api.openai.com") return providerReply(request);
    if (hostname === "127.0.0.1") return transport(input, init);
    throw new Error(`Unexpected request to ${hostname}.`);
  };

  const reader = `user_${randomUUID()}`,
    owner = `clerk:${reader}`;
  const store = new PostgresStore(owner, database.pool);
  const app = await createLux({ directory, worker: false, port: 0 });
  process.env.APP_ORIGIN = app.origin;
  await store.query(
    "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
    [owner, seal("sk-test-never-real", `${owner}:openai`)],
  );
  await store.query(
    `INSERT INTO lux_github_installations(owner,installation_id,account_login,github_user_id,access_box)
     VALUES($1,$2,'acme',99,$3)`,
    [
      owner,
      INSTALLATION,
      seal("user-token", `${owner}:${INSTALLATION}:github:access`),
    ],
  );
  const project = await store.insert(
    "project",
    projectSchema.parse({
      name: "Acme shop",
      origin: "https://shop.acme.example",
      mcps: [
        {
          name: "orders",
          url: "https://orders.acme.example/mcp",
          tools: ["refund"],
        },
      ],
    }),
  );
  const agent = await store.insert(
    "agent",
    agentSchema.parse({
      projectId: project.id,
      name: "Shop tester",
      task: "Test the shop as a customer.",
      mode: "vanilla",
      maxMinutes: 20,
      maxCostCents: 200,
      mcpTools: ["orders/refund"],
      additionalOrigins: ["https://api.acme.example"],
    }),
  );
  // Access that must never reach a preview.
  await store.query(
    "INSERT INTO lux_secrets(owner,project_id,name,value) VALUES($1,$2,'login',$3)",
    [
      owner,
      project.id,
      seal(
        JSON.stringify({
          username: "maya@acme.example",
          password: "production-password",
        }),
        `${owner}:${project.id}:login`,
      ),
    ],
  );

  const shell = app.server.listeners("request")[0] as (
    req: IncomingMessage,
    res: ServerResponse,
  ) => void;
  app.server.removeAllListeners("request");
  app.server.on("request", async (req, res) => {
    const path = new URL(req.url || "/", app.origin).pathname;
    if (!path.startsWith("/api/")) return shell(req, res);
    const picture = path.match(/^\/api\/check-picture\/(.+)\/(.+)\/(.+)$/);
    if (picture) {
      const [, run, evidence, signature] = picture as unknown as string[];
      const response = await checkPicture(new Request(app.origin + path), {
        params: Promise.resolve({
          run: run!,
          evidence: evidence!,
          signature: signature!,
        }),
      });
      res.writeHead(response.status, Object.fromEntries(response.headers));
      return res.end(await response.text());
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    let response: Response;
    try {
      const credential = String(req.headers.authorization || "").replace(
        "Bearer ",
        "",
      );
      const account = credential === "other" ? "clerk:user_other" : owner;
      response = await hostedAPI(
        new Request(app.origin + req.url, {
          method: req.method,
          headers: {
            "content-type": "application/json",
            origin: app.origin,
            "x-lux-csrf": csrf(account),
            ...(req.headers["idempotency-key"]
              ? { "idempotency-key": String(req.headers["idempotency-key"]) }
              : {}),
          },
          body: ["GET", "HEAD"].includes(req.method || "GET")
            ? undefined
            : Buffer.concat(chunks),
        }),
        account,
        credential
          ? {
              id: credential,
              owner: account,
              scopes: credential === "read" ? ["read"] : ["read", "run"],
            }
          : undefined,
        new PostgresStore(account, database.pool),
        account === owner
          ? { userId: reader, email: "maya@acme.example" }
          : { userId: "user_other" },
      );
    } catch (cause) {
      response = failure(cause);
    }
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  });

  // Next runs this work after each response; the test runs it on request.
  const later: (() => Promise<void>)[] = [];
  useAfterResponse((work) => later.push(work));
  const settle = async () => {
    while (later.length) await later.shift()!();
  };
  // One scheduler minute: the same two steps the cron runs, with due times
  // brought forward so the test does not wait.
  const tick = async () => {
    await settle();
    await database.pool.query(
      "UPDATE lux_preview_checks SET next_attempt_at=now() WHERE state IN ('waiting','running','reporting')",
    );
    await dispatchVanilla();
    await advancePreviewChecks();
    await settle();
  };
  let nextDeployment = 500;
  const site = await shop();
  return {
    origin: app.origin,
    pool: database.pool,
    store,
    owner,
    project,
    agent,
    github,
    sessions,
    tick,
    settle,
    // A company workspace with its own key, GitHub installation, and agent.
    async company() {
      const owner = `workspace:${randomUUID()}`;
      const company = new PostgresStore(owner, database.pool);
      const actors = {
        admin: `user_${randomUUID()}`,
        operator: `user_${randomUUID()}`,
        viewer: `user_${randomUUID()}`,
      };
      await company.query(
        "INSERT INTO lux_workspaces(owner,name,owner_actor) VALUES($1,'Acme',$2)",
        [owner, `clerk:${actors.admin}`],
      );
      for (const [role, user] of Object.entries(actors))
        await company.query(
          "INSERT INTO lux_workspace_members(id,owner,actor,role) VALUES($1,$2,$3,$4)",
          [randomUUID(), owner, `clerk:${user}`, role],
        );
      // Workspace creation adds the account that automatic runs act as.
      await createWorkspaceAutomation(company, owner, `clerk:${actors.admin}`);
      await company.query(
        "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
        [owner, seal("sk-test-never-real", `${owner}:openai`)],
      );
      await company.query(
        `INSERT INTO lux_github_installations(owner,installation_id,account_login,github_user_id,access_box)
         VALUES($1,$2,'acme',98,$3)`,
        [
          owner,
          INSTALLATION,
          seal("user-token", `${owner}:${INSTALLATION}:github:access`),
        ],
      );
      const project = await company.insert(
        "project",
        projectSchema.parse({
          name: "Acme shop",
          origin: "https://acme.example",
        }),
      );
      const agent = await company.insert(
        "agent",
        agentSchema.parse({ projectId: project.id, name: "Company tester" }),
      );
      return {
        store: company,
        agent,
        request: (
          role: keyof typeof actors,
          method: string,
          path: string,
          data?: unknown,
        ) =>
          hostedAPI(
            new Request(`${app.origin}/api${path}`, {
              method,
              headers: {
                "content-type": "application/json",
                origin: app.origin,
                "x-lux-csrf": csrf(owner),
                "x-lux-workspace": owner,
              },
              body: data === undefined ? undefined : JSON.stringify(data),
            }),
            `clerk:${actors[role]}`,
            undefined,
            undefined,
            { userId: actors[role] },
          ).catch(failure),
      };
    },
    push(pull: Pull) {
      const previous = github.pulls.get(pull.number);
      if (previous && previous.sha !== pull.sha)
        history.set(pull.number, [
          ...(history.get(pull.number) || []),
          previous.sha,
        ]);
      github.pulls.set(pull.number, pull);
    },
    // Sends a signed deployment_status webhook, as GitHub does.
    async deploy(
      input: {
        sha?: string;
        url?: string;
        environment?: string;
        id?: number;
      } = {},
    ) {
      const id = input.id ?? nextDeployment++;
      const body = Buffer.from(
        JSON.stringify({
          installation: { id: INSTALLATION },
          repository: REPOSITORY,
          deployment: {
            id,
            environment: input.environment ?? "Preview",
            sha: input.sha,
          },
          deployment_status: {
            id: id + 10000,
            state: "success",
            environment_url: input.url,
          },
        }),
      );
      const signature = `sha256=${createHmac("sha256", "synthetic-webhook").update(body).digest("hex")}`;
      if (!verifyGithubWebhook(body, signature)) throw new Error("Signature");
      await receiveGithubWebhook(
        new PostgresStore("__github__", database.pool),
        "deployment_status",
        JSON.parse(body.toString()),
      );
      return id;
    },
    // The sandbox reports that its browser is ready.
    async openBrowser(run: Run, account = owner) {
      await workerAPI(
        new Request(`${app.origin}/api/worker/native-browser`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${nativeBrowserToken(account, run)}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            runId: run.id,
            requestId: randomUUID(),
            method: "bootstrap",
            args: [],
          }),
        }),
        "native-browser",
      );
    },
    site,
    // Runs agent browser actions with the real executor. The preview's address
    // points at the local shop, and the evidence is saved under the run.
    async browse(
      run: Run,
      actions: Omit<Parameters<Executor["browserAction"]>[1], "identity">[],
    ) {
      const local = <T extends Run>(value: T): T => ({
        ...value,
        deadline: Date.now() + 600000,
        snapshot: {
          ...value.snapshot,
          project: {
            ...value.snapshot.project,
            origin: site.origin,
            allowLocal: true,
          },
        },
      });
      const executor = new Executor(
        new Proxy(store, {
          get(target, key) {
            if (key === "get")
              return async (kind: "run", id: string) =>
                local(await target.get(kind, id));
            const value = Reflect.get(target, key);
            return typeof value === "function" ? value.bind(target) : value;
          },
        }),
      );
      const saved: string[] = [];
      try {
        for (const action of actions) {
          const evidence = await executor.browserAction(local(run), {
            identity: "customer",
            ...action,
          });
          if (action.action === "screenshot") saved.push(evidence.id);
        }
      } finally {
        await executor.browser?.close();
      }
      return saved;
    },
    finish(run: Run, report: unknown) {
      const session = sessions.get(run.sessionId!)!;
      session.status = "idle";
      session.answer = JSON.stringify(report);
    },
    async checks() {
      return (
        await database.pool.query(
          "SELECT * FROM lux_preview_checks ORDER BY created_at,deployment_id",
        )
      ).rows as {
        id: string;
        sha: string;
        state: string;
        reason: string | null;
        run_id: string | null;
        pull_number: number | null;
        context: unknown;
        pull_title: string | null;
        attempts: number;
      }[];
    },
    async close() {
      useAfterResponse(undefined);
      globalThis.fetch = transport;
      await app.close();
      await site.close();
      await new Promise((done) => s3.close(done));
      await database.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}
