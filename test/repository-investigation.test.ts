// A project can be a public GitHub repository instead of a running app. Real
// PostgreSQL, run lifecycle and report saving; only GitHub and the model
// provider are stand-ins.
//
// Failures: a run reports a bug that an unmerged branch already fixes, or the
// check of a saved bug is told to leave it out for that reason; a repository address loses its name and becomes all of github.com;
// a run gets a saved sign-in, a tool or an address that code in a repository
// could misuse; the agent reads a later commit than the one its report is
// checked against; it is told to test an app; a repository Lux can't read
// starts a paid session, or an outage of GitHub ends the run; a finding is
// saved with code that is not in the repository, or with the wrong lines; one
// wrong quote loses the other findings; quoted code with quotes and token=
// breaks the report; a later run is not told which bugs are known, and reports
// one again as new; the second check of a finding tests an app; a browser that
// never starts ends a run that only reads code, or that run then outlives its
// time limit; a run whose session never started keeps its slot; an app's runs
// change.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { PostgresStore } from "../src/postgres.ts";
import {
  agentSchema,
  inScope,
  prepareProject,
  projectSchema,
  validateAgentProject,
} from "../src/domain.ts";
import type { Agent, Project, Run } from "../src/domain.ts";
import { codeReader, findQuote, quotableLines } from "../src/code-evidence.ts";
import { githubIssueReport } from "../src/github-issue.ts";
import { publicGithub } from "./public-github.ts";
import { newestCommit, repositoryBranches } from "../src/github-source.ts";
import { preflight } from "../src/preflight.ts";
import { jiraIssueSections } from "../src/jira.ts";
import { linearIssueText } from "../src/linear.ts";
import { createAgentInput, createInput } from "../src/discord-commands.ts";
import { parseAdvancedCommand } from "../src/advanced-command.ts";
import {
  repositoryAgent,
  repositoryAt,
  targetName,
} from "../src/repository-address.ts";
import { DEFAULT_TEST, INVESTIGATION_TASK } from "../src/test-defaults.ts";
import { planQuickstart, quickstartDraft } from "../src/quickstart.ts";
import { projectRepository } from "../src/repository-address.ts";
import { investigationTask } from "../src/agent-instructions.ts";
import { publicReasons } from "../src/public-reason.ts";
import { discordRunOutcome } from "../src/discord-run-outcome.ts";
import { useAfterResponse } from "../src/after-response.ts";
import { enqueue } from "../src/hosted-runs.ts";
import { saveLogin } from "../src/login-credentials.ts";
import { AgentsAPI } from "../src/provider.ts";
import { seal } from "../src/secrets.ts";
import { reconcileVanillaRun } from "../src/vanilla.ts";
import { startScheduled } from "./scheduled-start.ts";

const FIRST = "a".repeat(40);
const LATER = "b".repeat(40);
const SOURCE = [
  "export function total(items) {",
  "  let sum = 0;",
  "  for (let i = 1; i < items.length; i++) {",
  "    sum += items[i].price;",
  "  }",
  "  return sum;",
  "}",
  "",
  'const url = `/pay?token="${id}"`;',
  "  return sum;",
].join("\n");

const pkt = (text: string) =>
  (text.length + 4).toString(16).padStart(4, "0") + text;

// The two public GitHub addresses Lux reads, with one repository behind them.
function githubStandIn() {
  const github = {
    commit: FIRST,
    down: false,
    requests: [] as string[],
    restore: () => {
      globalThis.fetch = transport;
    },
  };
  const transport = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.hostname === "api.openai.com") {
      assert.match(url.pathname, /^\/v1\/models\//);
      return Response.json({ id: url.pathname.split("/").at(-1) });
    }
    if (!/^(raw\.githubusercontent|github)\.com$/.test(url.hostname))
      return transport(input, init);
    github.requests.push(url.pathname);
    assert.equal(request.headers.get("authorization"), null);
    if (github.down) return new Response("", { status: 503 });
    if (url.hostname === "github.com") {
      if (url.pathname === "/acme/moved.git/git-upload-pack")
        return new Response(null, {
          status: 301,
          headers: { location: "https://github.com/acme/new.git" },
        });
      if (url.pathname !== "/acme/shop.git/git-upload-pack")
        return new Response("", { status: 401 });
      const wanted = /ref-prefix (\S+)/.exec(await request.text())![1]!;
      const lines =
        wanted === "HEAD"
          ? [`${github.commit} HEAD symref-target:refs/heads/main\n`]
          : wanted === "refs/heads/next"
            ? [
                `${LATER} refs/heads/next-year\n`,
                `${github.commit} refs/heads/next\n`,
              ]
            : ["release/2.x", "fix(core)", "issue-#12"]
                  .map((name) => `refs/heads/${name}`)
                  .includes(wanted)
              ? [`${github.commit} ${wanted}\n`]
              : [];
      return new Response(lines.map(pkt).join("") + "0000");
    }
    return url.pathname === `/acme/shop/${FIRST}/src/total.js`
      ? new Response(SOURCE)
      : new Response("", { status: 404 });
  };
  return github;
}

// One session that ends with the given report.
class ReportingAPI extends AgentsAPI {
  input = "";
  request?: ReturnType<AgentsAPI["vanillaRequest"]>;
  sessions = 0;
  report: unknown;
  constructor(report?: unknown) {
    super("synthetic-investigation");
    this.report = report;
  }
  view(status: string) {
    return {
      id: "sesn_investigation",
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
  override async retrieve() {
    return this.view("idle");
  }
  override async latestTurn() {
    return {
      ...this.view("completed"),
      id: "turn_investigation",
      error: null,
      finalAnswer: JSON.stringify(this.report),
    } as unknown as Awaited<ReturnType<AgentsAPI["latestTurn"]>>;
  }
  override async listArtifacts() {
    return { data: [], has_more: false };
  }
  override async listItems() {
    return { data: [], has_more: false };
  }
  override async listTurns() {
    return { data: [], has_more: false };
  }
  override async listDiagnostics() {
    return { data: [], has_more: false };
  }
  override async cancel() {}
  override async findAttempt() {
    return undefined;
  }
  override async delete() {}
}

// The sign-in that the session receives.
const savedLogin = (api: ReportingAPI) =>
  (api.request!.environment.env as Record<string, string>).LUX_TEST_PASSWORD;

const finding = (
  title: string,
  text: string,
  line: number,
  changes: Record<string, unknown> = {},
) => ({
  title,
  severity: "high",
  impact: "Customers pay too little.",
  expected: "The total includes every item.",
  actual: `${title}, so the total is too low.`,
  rootCause: "The loop starts at 1.",
  steps: "Call `total` with one item.\nRead the result.",
  suggestedFix: "Start the loop at 0.",
  evidence: "`total([{ price: 5 }])` never enters the loop.",
  code: [{ path: "src/total.js", line, text }],
  duplicateOf: null,
  ...changes,
});
const report = (...findings: unknown[]) => ({
  findings,
  blockers: [],
  coverage: { tested: ["Order totals"], notTested: ["Refunds"] },
  blockersStoppedTesting: false,
});

test("a repository address is a project of its own", () => {
  for (const address of [
    "https://github.com/acme/shop",
    "https://github.com/acme/shop.git",
    "https://github.com/acme/shop/",
    "https://github.com/acme/shop/tree/main/src?tab=readme#start",
    "http://github.com/acme/shop",
    "https://www.github.com/acme/shop",
    "https://github.com//acme//shop",
    "https://github.com:443/acme/shop",
  ]) {
    const project = projectSchema.parse({ origin: address });
    assert.equal(project.origin, "https://github.com/acme/shop");
    assert.equal(projectRepository(project), "acme/shop");
  }
  for (const [address, origin] of [
    ["https://shop.example/acme/shop", "https://shop.example"],
    [
      "https://github.com.evil.example/acme/shop",
      "https://github.com.evil.example",
    ],
    ["https://github.com/acme", "https://github.com"],
  ] as const) {
    const project = projectSchema.parse({ origin: address });
    assert.equal(project.origin, origin);
    assert.equal(projectRepository(project), undefined);
  }

  const project = projectSchema.parse({
    origin: "https://github.com/acme/shop",
  });
  assert.equal(prepareProject(project, []).name, "acme/shop");
  assert.throws(
    () => prepareProject({ ...project, allowLocal: true }, []),
    /repository project/,
  );
  assert.throws(
    () => prepareProject({ ...project, name: "Copy" }, [{ ...project }]),
    /already exists for this repository/,
  );
  const agent = agentSchema.parse({ projectId: "p", branch: "release/2.x" });
  validateAgentProject(agent, project);
  for (const changes of [
    { mcpTools: ["orders/refund"] },
    { apiCredentials: ["GitHub"] },
    { additionalOrigins: ["https://api.example"] },
    { inputFiles: [randomUUID()] },
    { software: { clis: ["gh"] } },
    { execution: "local_worker" },
  ] as Partial<Agent>[])
    assert.throws(
      () => validateAgentProject({ ...agent, ...changes }, project),
      /repository/,
      JSON.stringify(changes),
    );
  assert.throws(
    () =>
      validateAgentProject(
        agent,
        projectSchema.parse({ origin: "https://shop.example" }),
      ),
    /branch/,
  );
  for (const branch of [
    "--upload-pack=x",
    "a b",
    "a..b",
    "main\nHEAD",
    "/main",
    "main/",
    "a/.b",
    "x.lock",
    "x.lock/y",
    "a//b",
    "a.",
    "@",
    "a@{1}",
    "\u2028..",
    ...[..."~^:?*[\\\t\x7f"].map((character) => `a${character}b`),
  ])
    assert(!agentSchema.safeParse({ projectId: "p", branch }).success, branch);
  // Every other name that Git accepts, and none of them can end the sentence
  // that names it for the agent.
  for (const branch of [
    "fix(core)",
    "a,b",
    "$(id)",
    "it's",
    'say"stop"',
    "100%",
    "issue-#12",
    "日本語/🚀",
    "a\u2028b",
    "@/x",
  ]) {
    assert.equal(
      agentSchema.parse({ projectId: "p", branch }).branch,
      branch,
      branch,
    );
    const [said, command] = investigationTask({
      repository: "acme/shop",
      branch,
      commit: FIRST,
    }).split(/[\n\u2028]/);
    assert(said!.includes(`, commit ${FIRST}. This command clones`), said);
    assert(!command!.includes(branch), command);
  }

  // The tools for running apps must refuse every address, GitHub included.
  for (const url of [
    "https://github.com/acme/shop",
    "https://github.com/",
    "/",
    "https://shop.example/",
  ])
    assert(!inScope(url, "GET", { project, agent } as Run["snapshot"]), url);

  const draft = quickstartDraft({
    prompt: "https://github.com/acme/shop/ Look at the invoices.",
  });
  assert.equal(draft.agent.name, "acme/shop");
  assert.equal(draft.agent.task, "Look at the invoices.");
  assert.match(
    quickstartDraft({ prompt: "https://github.com/acme/shop.git" }).agent.task,
    /codebase/,
  );
  // Chat makes the same project, and does not lose part of a longer link.
  const chat = createInput(
    "https://github.com/acme/shop | Shop code | Find bugs",
  );
  assert.equal(chat.origin, "https://github.com/acme/shop");
  assert.throws(
    () => createInput("https://github.com/acme/shop/tree/next | Code | Look"),
    /own address/,
  );
  const unnamed = createAgentInput("https://github.com/acme/shop").agent;
  assert.equal(unnamed.name, "acme/shop");
  assert.match(unnamed.task, /codebase/);
  assert.deepEqual(
    parseAdvancedCommand("launch https://github.com/acme/shop")!.body,
    {
      project: { origin: "https://github.com/acme/shop" },
      agent: { name: "acme/shop", task: unnamed.task },
      start: true,
      reuseProject: true,
    },
  );
  assert.throws(
    () => parseAdvancedCommand("launch https://github.com/acme/shop/tree/next"),
    /own address/,
  );
  for (const address of [
    "http://github.com/acme/shop",
    "https://www.github.com/acme/shop/",
    "http://www.github.com/acme/shop.git",
    "https://github.com/acme//shop",
    "https://github.com:443/acme/shop",
  ]) {
    const { body } = parseAdvancedCommand(`launch ${address}`)!;
    assert.deepEqual((body as { project: unknown }).project, {
      origin: "https://github.com/acme/shop",
    });
    assert.equal(createInput(`${address} | Code | Look`).origin, chat.origin);
    const { agent } = quickstartDraft({ prompt: `${address} Look.` });
    assert.equal(agent.task, "Look.");
    assert.throws(
      () => parseAdvancedCommand(`launch ${address}/tree/next`),
      /own address/,
    );
  }
  // The dashboard's short form works in a chat too. Anything else says what to
  // write instead of "Invalid URL".
  for (const address of ["acme/shop", "github.com/acme/shop"]) {
    assert.equal(createAgentInput(address).origin, chat.origin);
    assert.equal(createInput(`${address} | Code | Look`).origin, chat.origin);
    const { body } = parseAdvancedCommand(`launch ${address}`)!;
    assert.deepEqual((body as { project: unknown }).project, {
      origin: chat.origin,
    });
  }
  assert.equal(
    createAgentInput("staging.example.com").origin,
    "https://staging.example.com",
  );
  assert.equal(
    createAgentInput("http://localhost:3000").origin,
    "http://localhost:3000",
  );
  for (const address of ["shop", "", "acme shop"]) {
    assert.throws(() => createAgentInput(address), /owner\/repository/);
  }
  assert.throws(() => createAgentInput("ftp://shop.example"), /HTTP\(S\)/);
  for (const address of [
    "https://github.com.evil.example/acme/shop",
    "https://github.com:8443/acme/shop",
    "https://gist.github.com/acme/shop",
    "https://github.com/acme",
  ])
    assert.equal(repositoryAt(address), undefined, address);
  assert.equal(targetName("https://github.com/acme/shop"), "acme/shop");
  assert.equal(targetName("https://shop.example:8443"), "shop.example:8443");
  assert.throws(
    () =>
      prepareProject(
        projectSchema.parse({ origin: "https://github.com/Acme/Shop" }),
        [{ name: "acme/shop", origin: "https://github.com/acme/shop" }],
      ),
    /already exists for this repository/,
  );
  assert.equal(
    quickstartDraft({ prompt: "https://shop.example Pay" }).agent.name,
    "shop.example",
  );
});

test("a repository's agent needs no task and no name", () => {
  const project = { id: "shop", origin: "https://github.com/acme/shop" };
  const named = (input: object, ...names: string[]) =>
    repositoryAgent(
      agentSchema.parse({ projectId: "shop", ...input }),
      project,
      names.map((name) => ({ name, projectId: "shop" })),
    );
  assert.equal(named({}).name, "acme/shop");
  assert.equal(named({}).task, INVESTIGATION_TASK);
  // Two agents on one repository are never called the same.
  assert.equal(named({}, "Acme/Shop").name, "acme/shop 2");
  assert.equal(
    named({ name: "acme/shop" }, "acme/shop", "acme/shop 2").name,
    "acme/shop 3",
  );
  assert.equal(named({ branch: "next" }, "acme/shop").name, "acme/shop (next)");
  assert(named({ branch: "b".repeat(200) }).name.length <= 200);
  // What a person wrote stays, and so does everything about an app.
  const own = named({ name: "Billing", task: "Look at the invoices." });
  assert.equal(own.name, "Billing");
  assert.equal(own.task, "Look at the invoices.");
  const app = repositoryAgent(
    agentSchema.parse({ projectId: "app" }),
    { id: "app", origin: "https://shop.example" },
    [],
  );
  assert.equal(app.name, "Find any bug");
  assert.equal(app.task, DEFAULT_TEST.task);
});

test("a link into a repository keeps what it points at", async () => {
  const github = githubStandIn();
  try {
    const plan = async (prompt: string) => {
      const { agent } = await planQuickstart({} as PostgresStore, { prompt });
      return [agent.branch, agent.task];
    };
    const at = "https://github.com/acme/shop";
    assert.deepEqual(
      await plan(`${at}/tree/next?tab=readme-ov-file#tax Look.`),
      ["next", "Look."],
    );
    assert.deepEqual(
      await plan("http://www.github.com/acme/shop/tree/next Go."),
      ["next", "Go."],
    );
    for (const branch of ["next", "release/2.x"])
      assert.deepEqual(await plan(`${at}/tree/${branch} Look here.`), [
        branch,
        "Look here.",
      ]);
    // An issue, a file, a tag, a commit and a folder.
    for (const [link, branch] of [
      ["fix(core)", "fix(core)"],
      ["issue-%2312", "issue-#12"],
    ])
      assert.deepEqual(await plan(`${at}/tree/${link} Look here.`), [
        branch,
        "Look here.",
      ]);
    assert.deepEqual(await plan(`${at} (or ${at}/tree/next).`), [
      undefined,
      `(or ${at}/tree/next).`,
    ]);
    for (const path of [
      "/tree/%E0%A4%A",
      "/issues/5",
      "/blob/main/src/total.js",
      "/tree/v5.0.0",
      `/tree/${FIRST}`,
      "/tree/main/src",
    ])
      for (const prompt of [`${at}${path} Look here.`, `${at}${path}`])
        assert.deepEqual(await plan(prompt), [undefined, prompt]);
    github.down = true;
    await assert.rejects(plan(`${at}/tree/next`), /GitHub did not answer/);
    assert.deepEqual(await plan(`${at} Look here.`), [undefined, "Look here."]);
  } finally {
    github.restore();
  }
});

// Failure cases: the default branch isn't known or isn't listed; a private
// repository, an empty one or an outage looks like one without branches; a very
// long list is cut off without saying so.
test("the branches of a public repository", async (t) => {
  const many = [
    ...Array.from({ length: 501 }, (_, index) => `b${index}`),
    "feature/tax",
    "zeta",
  ];
  const github = publicGithub({
    "acme/shop": ["main", "next", "release/2.x"],
    "acme/busy": many,
    "acme/huge": [
      "main",
      "team",
      ...Array.from({ length: 25_000 }, (_, index) =>
        `team-${index}`.padEnd(40, "x"),
      ),
      "zeta",
    ],
    "acme/empty": [],
  });
  t.after(github.restore);
  assert.deepEqual(await repositoryBranches("acme/shop"), {
    repository: "acme/shop",
    defaultBranch: "main",
    branches: ["main", "next", "release/2.x"],
    more: false,
  });
  const busy = await repositoryBranches("acme/busy");
  assert.deepEqual([busy.branches.length, busy.more], [500, true]);
  // A link names its branch wherever that is in the list, and a branch that is
  // gone, a tag or a commit is not one.
  const linked = async (repository: string, link: string) =>
    (await repositoryBranches(repository, link)).linked;
  assert.equal(await linked("acme/busy", "zeta"), "zeta");
  assert.equal(
    await linked("acme/busy", "feature/tax/src/total.js"),
    "feature/tax",
  );
  assert.equal(await linked("acme/busy", "gone"), null);
  assert.equal(await linked("acme/shop", "next/src"), "next");
  assert.equal(await linked("acme/shop", "nex"), null);
  assert.equal(await linked("acme/shop", "a b"), null);
  // Longer than Lux reads: the start of the list, and any branch by its name.
  const huge = await repositoryBranches("acme/huge", "zeta/src");
  assert.deepEqual(
    [huge.defaultBranch, huge.branches.length, huge.more, huge.linked],
    ["main", 500, true, "zeta"],
  );
  assert.equal(await linked("acme/huge", "gone"), null);
  assert.equal((await newestCommit("acme/huge", "team")).branch, "team");
  await assert.rejects(repositoryBranches("acme/empty"), /has no commits/);
  await assert.rejects(repositoryBranches("acme/secret"), {
    message:
      "Lux can't read acme/secret. Check its name. If it is private, it must be added from your connected GitHub account.",
    status: 409,
  });
  github.down = true;
  await assert.rejects(repositoryBranches("acme/shop"), {
    message: "GitHub did not answer. Try again.",
    status: 409,
  });
  github.limited = 700;
  await assert.rejects(repositoryBranches("acme/shop"), {
    message: "GitHub is limiting requests from Lux. Try again in 12 minutes.",
    status: 409,
  });
});

test("Lux finds the quoted lines itself", () => {
  const find = (text: string, line = 1) =>
    findQuote(quotableLines(SOURCE), { path: "src/total.js", line, text });
  assert.deepEqual(
    find("for (let i = 1; i < items.length; i++) {\nsum += items[i].price;\n"),
    {
      startLine: 3,
      endLine: 4,
      text: "  for (let i = 1; i < items.length; i++) {\n    sum += items[i].price;",
    },
  );
  assert.equal(find("  return sum;", 2)!.startLine, 6);
  assert.equal(find("  return sum;", 11)!.startLine, 10, "the nearest one");
  assert.equal(find("for (let i = 0; i < items.length; i++) {"), undefined);
  assert.throws(() => find("}"), /Quote between/);
});

// Failures: a file is split and redacted again for every quote from it; a quote
// from one file is looked up in another; a credential in a file is shown.
test("Lux prepares a file once, however many quotes come from it", async () => {
  let splits = 0;
  const file = (text: string) => {
    const value = Object(text) as string;
    value.split = ((...args: [string]) => {
      splits++;
      return text.split(...args);
    }) as typeof value.split;
    return value;
  };
  const lines = Array.from({ length: 60 }, (_, i) => `const value${i} = ${i};`);
  const files: Record<string, string> = {
    "src/one.js": file(lines.join("\n")),
    "src/two.js": file(`const other = "Bearer abcdefghijklmnop1234";\n`),
  };
  const read = codeReader(
    { repository: "acme/shop", branch: "main", commit: "a".repeat(40) },
    (path) => files[path],
  );
  const quotes = lines.map((text, i) => ({
    path: "src/one.js",
    line: i + 1,
    text,
  }));
  const found = [...(await read(quotes)), ...(await read(quotes))];
  assert.deepEqual(
    found.map(({ startLine, text }) => [startLine, text]),
    [...lines, ...lines].map((text, i) => [(i % 60) + 1, text]),
  );
  assert.equal(splits, 1);
  await assert.rejects(
    read([{ path: "src/two.js", line: 1, text: lines[0]! }]),
    /not in src\/two\.js/,
  );
  const [secret] = await read([
    { path: "src/two.js", line: 1, text: files["src/two.js"]!.toString() },
  ]);
  assert(!secret!.text.includes("abcdefghijklmnop1234"), secret!.text);
});

test(
  "a run reads one commit and saves only code that is in it",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async () => {
    const url = new URL(process.env.LUX_TEST_DATABASE_URL!);
    assert.match(url.pathname, /^\/lux_test_/);
    const schema = `repository_${randomUUID().replaceAll("-", "")}`;
    const admin = new Pool({ connectionString: url.href });
    await admin.query(`CREATE SCHEMA ${schema}`);
    url.searchParams.set("options", `-c search_path=${schema}`);
    Object.assign(process.env, {
      DATABASE_URL: url.href,
      LUX_CSRF_SECRET: "synthetic-repository-secret",
      LUX_RUNTIME: "hosted",
      NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "test",
      CLERK_SECRET_KEY: "test",
      CLERK_WEBHOOK_SIGNING_SECRET: "test",
      CRON_SECRET: "test",
      LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
      APP_ORIGIN: "https://lux.test",
    });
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
      if (!body) return response.writeHead(404).end();
      return response
        .writeHead(200, { "content-length": body.length })
        .end(body);
    });
    await new Promise<void>((done) => storage.listen(0, "127.0.0.1", done));
    Object.assign(process.env, {
      AWS_ENDPOINT_URL_S3: `http://127.0.0.1:${(storage.address() as { port: number }).port}`,
      AWS_REGION: "us-east-1",
      AWS_ACCESS_KEY_ID: "local-fixture",
      AWS_SECRET_ACCESS_KEY: "local-fixture",
      S3_BUCKET: "lux-test",
    });
    const pool = new Pool({ connectionString: url.href });
    const store = new PostgresStore(`repository:${randomUUID()}`, pool);
    const github = githubStandIn();
    try {
      await migrate(pool);
      // The test checks each run itself.
      useAfterResponse(() => {});
      await store.query(
        "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
        [store.owner, seal("sk-test-never-real", `${store.owner}:openai`)],
      );
      const makeProject = async (origin: string) => {
        const project = await store.insert(
          "project",
          projectSchema.parse({ origin }),
        );
        await saveLogin(store, project.id, {
          username: "maya",
          password: "saved-password",
        });
        return project;
      };
      const makeAgent = (project: Project, branch?: string) =>
        store.insert(
          "agent",
          agentSchema.parse({
            projectId: project.id,
            task: "Check the order totals.",
            ...(branch ? { branch } : {}),
          }),
        );
      // Runs start as they do for a person, and end before the next one starts.
      const makeRun = (agent: Agent, findingId?: string) =>
        enqueue(store, agent.id, false, findingId, "api");
      const finish = async (id: string, api: ReportingAPI) => {
        for (let check = 0; check < 6; check++) {
          await reconcileVanillaRun(store, id, api);
          const run = await store.get("run", id);
          if (["completed", "failed", "stopped", "blocked"].includes(run.state))
            return run;
        }
        return store.get("run", id);
      };
      const shop = await makeProject("https://github.com/acme/shop");
      const agent = await makeAgent(shop);
      const investigate = async (answer: unknown, findingId?: string) => {
        const api = new ReportingAPI(answer);
        const { id } = await makeRun(agent, findingId);
        return { api, run: await finish(id, api) };
      };

      // Starting: one commit, and nothing the code could misuse.
      const quote = "  for (let i = 1; i < items.length; i++) {";
      const first = await investigate(
        report(
          finding("The first item is free", quote, 30),
          finding(
            "The payment link is broken",
            'const url = `/pay?token="${id}"`;',
            9,
          ),
          finding("Made up", "for (const item of items) {", 3),
          finding("Another file", quote, 3, {
            code: [{ path: "src/none.js", line: 3, text: quote }],
          }),
          finding("Outside", quote, 3, {
            code: [{ path: "../secrets.js", line: 3, text: quote }],
          }),
        ),
      );
      assert.deepEqual(first.run.investigation, {
        repository: "acme/shop",
        branch: "main",
        commit: FIRST,
      });
      assert.equal(first.api.sessions, 1);
      assert(first.api.input.includes(`origin ${FIRST} `));
      assert.match(first.api.input, /Check the order totals\./);
      assert.doesNotMatch(first.api.input, /primaryEvidenceId|viewport/);
      assert.match(first.api.input, /branch that is not merged/);
      assert.equal(savedLogin(first.api), undefined);
      assert.match(
        first.api.request!.agent.instructions,
        /investigates a codebase/,
      );
      assert.doesNotMatch(
        first.api.request!.agent.instructions,
        /autonomous software tester/,
      );

      // Saving: the lines Lux read, wherever the agent thought they were.
      assert.equal(first.run.state, "completed", first.run.error);
      const saved = await store.forRun("finding", first.run.id);
      assert.deepEqual(
        saved.map((item) => item.title),
        ["The first item is free", "The payment link is broken"],
      );
      // Nothing was run, so the log does not say that it was reproduced.
      const [reported] = await store.forRun("evidence", first.run.id);
      assert.equal(reported!.action.action, "Agent report");
      assert.deepEqual(saved[0]!.sourceCode, [
        {
          path: "src/total.js",
          startLine: 3,
          endLine: 3,
          text: quote,
          url: `https://github.com/acme/shop/blob/${FIRST}/src/total.js#L3`,
        },
      ]);
      assert.equal(saved[0]!.rootCause, "The loop starts at 1.");
      assert.equal(
        saved[0]!.surface,
        "https://github.com/acme/shop/blob/main/src/total.js",
      );
      assert.match(saved[0]!.verification!, /aaaaaaa.*did not run it/);
      assert.match(saved[0]!.code!, /^[A-Z]+-1$/, "The short code stays");
      assert.equal(saved[1]!.sourceCode![0]!.startLine, 9);
      const events = (await store.forRun("event", first.run.id)).map(
        (event) => event.message,
      );
      assert.equal(
        events.filter((message) => /was not saved/.test(message)).length,
        3,
        events.join("\n"),
      );
      assert.equal(
        github.requests.filter((path) => path.endsWith("/total.js")).length,
        1,
        "Each file is read once",
      );
      const issue = await githubIssueReport(store, saved[0]!.id);
      assert.equal(issue.repository, "acme/shop");
      for (const text of [
        issue.body,
        linearIssueText(saved[0]!, "marker"),
        JSON.stringify(jiraIssueSections(saved[0]!)),
      ]) {
        assert(text.includes(saved[0]!.sourceCode[0]!.url));
        assert.match(text, /Root cause/);
      }

      // Later runs know the bug, read the newest commit and link a repeat.
      const again = await investigate(
        report(
          finding("Totals skip an item", quote, 3, {
            duplicateOf: saved[0]!.id,
          }),
        ),
      );
      assert(again.api.input.includes(saved[0]!.id));
      assert.match(again.api.input, /"file":"main\/src\/total\.js"/);
      assert.match(again.api.input, /Refunds/, "what the first run left out");
      const [repeat] = await store.forRun("finding", again.run.id);
      assert.equal(repeat!.status, "duplicate");
      assert.equal(repeat!.duplicateOf, saved[0]!.id);

      // A second check reads the code instead of testing an app.
      const check = await investigate(
        {
          status: "still_failing",
          expected: saved[0]!.expected,
          actual: "The loop still starts at 1.",
          steps: "Read `src/total.js`.",
          evidence: "Line 3.",
          blockers: [],
        },
        saved[0]!.id,
      );
      assert.match(check.api.input, /try to disprove the report/);
      assert.doesNotMatch(check.api.input, /branch that is not merged/);
      assert(check.api.input.includes(FIRST));
      assert.equal(check.run.fixResult?.status, "still_failing");

      // Another agent on the same branch goes on where the first one stopped.
      const colleague = new ReportingAPI(report());
      await finish((await makeRun(await makeAgent(shop))).id, colleague);
      assert.match(colleague.input, /earlier runs in this repository reached/);
      assert.match(colleague.input, /Refunds/);

      // A branch, and a commit that moves while the agent works.
      const branch = await makeAgent(shop, "next");
      const moving = await makeRun(branch);
      const api = new ReportingAPI(report(finding("Still free", quote, 3)));
      await reconcileVanillaRun(store, moving.id, api);
      github.commit = LATER;
      await reconcileVanillaRun(store, moving.id, api);
      const moved = await store.get("run", moving.id);
      assert.equal(moved.investigation!.branch, "next");
      assert.equal(moved.investigation!.commit, FIRST);
      assert.equal((await store.forRun("finding", moving.id)).length, 1);
      github.commit = FIRST;

      // No session for a repository or branch that Lux can't read.
      for (const [origin, name, reason] of [
        ["https://github.com/acme/private", undefined, /can't read acme/],
        ["https://github.com/acme/moved", undefined, /has moved/],
        ["https://github.com/acme/shop", "gone", /no branch named gone/],
      ] as const) {
        const project =
          origin === shop.origin ? shop : await makeProject(origin);
        const run = await makeRun(await makeAgent(project, name));
        const refused = new ReportingAPI();
        await reconcileVanillaRun(store, run.id, refused);
        const ended = await store.get("run", run.id);
        assert.equal(ended.state, "failed");
        assert.match(ended.error!, reason);
        assert.equal(refused.sessions, 0);
      }
      await assert.rejects(newestCommit("acme/shop", "nex"), /no branch/);

      // The check before a run says the same.
      for (const [name, status, detail] of [
        [undefined, "pass", /acme\/shop, branch main, at commit aaaaaaa/],
        ["gone", "fail", /no branch named gone/],
      ] as const) {
        const { checks } = await preflight(
          store,
          (await makeAgent(shop, name)).id,
          async () => true,
          { hostedServer: true },
        );
        const access = checks.find(
          (item) => item.label === "Repository access",
        );
        assert.equal(access?.status, status);
        assert.match(access.detail, detail);
        assert(!checks.some((item) => item.label === "Target access"));
      }

      // Reading that is blocked says so in its own words, also outside Lux.
      const stuck = await investigate({
        ...report(),
        blockers: ["The repository could not be cloned."],
        blockersStoppedTesting: true,
      });
      assert.equal(stuck.run.state, "blocked");
      assert.equal(stuck.run.stopReason, "Investigation blocked");
      assert.equal(
        publicReasons(stuck.run).stopReason,
        "Investigation blocked",
      );
      assert.equal(discordRunOutcome(stuck.run), "The run couldn’t finish");
      assert(
        (await store.forRun("event", stuck.run.id)).some((event) =>
          event.message.startsWith("The investigation was blocked."),
        ),
      );
      // A run saved before that keeps its reason.
      assert.equal(
        publicReasons({ stopReason: "Testing blocked" }).stopReason,
        "Testing blocked",
      );

      // Two schedules on one repository are due at the same time every day.
      const daily = [await makeAgent(shop), await makeAgent(shop, "next")];
      const started = async (id: string) =>
        (await store.list("run")).filter((run) => run.agentId === id);
      for (let day = 1; day <= 4; day++) {
        for (const { id } of daily)
          await store.update("agent", id, {
            intervalMinutes: 1440,
            nextRunAt: Date.now() - 1000,
            lastScheduledRunAt: undefined,
          });
        for (const { id } of daily) await startScheduled(store, id);
        for (const { id } of daily) {
          const runs = await started(id);
          assert.equal(runs.length, day);
          await finish(runs[0]!.id, new ReportingAPI(report()));
        }
      }
      // Two agents that act on one app still take turns.
      const site = await makeProject("https://turns.example");
      const turns = [await makeAgent(site), await makeAgent(site)];
      for (const { id } of turns)
        await store.update("agent", id, {
          intervalMinutes: 1440,
          nextRunAt: Date.now() - 1000,
        });
      for (const { id } of turns) await startScheduled(store, id);
      const [acting] = await started(turns[0]!.id);
      assert.equal((await started(turns[1]!.id)).length, 0);
      await finish(acting!.id, new ReportingAPI(report()));

      // An outage passes: the run waits, then starts.
      const waiting = await makeRun(agent);
      const later = new ReportingAPI(report());
      github.down = true;
      await assert.rejects(reconcileVanillaRun(store, waiting.id, later));
      assert.equal((await store.get("run", waiting.id)).state, "queued");
      assert.equal(later.sessions, 0);
      github.down = false;
      await reconcileVanillaRun(store, waiting.id, later);
      assert.equal(later.sessions, 1);

      // Reading code needs no browser, so one that never starts ends nothing.
      await assert.rejects(makeRun(await makeAgent(shop)), /scope overlaps/);
      const reading = await makeRun(await makeAgent(shop, "next"));
      const reader = new ReportingAPI(report());
      reader.retrieve = async () => reader.view("in_progress");
      await reconcileVanillaRun(store, reading.id, reader);
      const slow = await store.get("run", reading.id);
      assert.equal(slow.nativeBrowserReadyAt, undefined);
      if (slow.nativeBrowserStartedAt)
        await store.update("run", reading.id, {
          nativeBrowserStartedAt: new Date(Date.now() - 240000).toISOString(),
        });
      await reconcileVanillaRun(store, reading.id, reader);
      const still = await store.get("run", reading.id);
      assert.equal(still.state, "running", still.stopReason);
      // Its own time limit still ends it.
      await store.update("run", reading.id, { deadline: Date.now() - 1000 });
      await reconcileVanillaRun(store, reading.id, reader);
      const late = await store.get("run", reading.id);
      assert.notEqual(late.state, "running");
      assert.doesNotMatch(late.stopReason!, /Browser/);
      reader.retrieve = async () => reader.view("idle");
      await finish(reading.id, reader);
      await finish(waiting.id, later);
      // A session that never started still gives its slot back.
      const lost = await makeRun(await makeAgent(shop));
      await store.update("run", lost.id, {
        investigation: still.investigation,
        sessionCreating: true,
        nativeBrowserStartedAt: new Date(Date.now() - 240000).toISOString(),
      });
      await reconcileVanillaRun(store, lost.id, new ReportingAPI());
      assert.notEqual((await store.get("run", lost.id)).state, "queued");

      // An app's run is what it was.
      const app = await makeProject("https://shop.example");
      const hunt = await makeRun(await makeAgent(app));
      const tester = new ReportingAPI(report());
      const before = github.requests.length;
      await reconcileVanillaRun(store, hunt.id, tester);
      assert.equal(github.requests.length, before);
      assert.equal((await store.get("run", hunt.id)).investigation, undefined);
      assert.match(tester.input, /primaryEvidenceId/);
      assert.equal(savedLogin(tester), "saved-password");
      assert.match(
        tester.request!.agent.instructions,
        /autonomous software tester/,
      );
    } finally {
      useAfterResponse(undefined);
      github.restore();
      storage.close();
      storage.closeAllConnections();
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  },
);
