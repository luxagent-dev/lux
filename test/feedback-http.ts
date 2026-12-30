// Failure cases, written before the code:
// - An agent cannot find the tool, or a report never reaches Lux support.
// - The email lacks the account, workspace, run or request needed to look into it.
// - Text in a report changes who gets the email or its subject.
// - A report carries a login token from the app it is about.
// - Sending again after a lost response sends a second email.
// - One person uses up the email everyone shares, from one or many workspaces,
//   at once, or through a service account. All accounts together send unlimited
//   email.
// - A report the provider refused is called sent, or uses up the day's reports.
// - A database error halfway through counting uses up one of the person's reports.
// - A read-only token or a viewer sends text out of a workspace.
// - A report names a run from another account.
// - Someone else's Lux server sends its customers' text to Lux support.
// - The provider key reaches a customer response.
// Uses the real MCP client and handlers and PostgreSQL. Only the email provider
// is a fixture.
import "./clerk-accounts.ts";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { authenticateCustomer } from "../src/customer-access.ts";
import { customerMCP } from "../src/customer-mcp.ts";
import { customerRequest, sessionRequest } from "../src/customer-requests.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { csrf, failure, hostedAPI } from "../src/hosted-api.ts";
import { PostgresStore, database } from "../src/postgres.ts";
import { digest } from "../src/secrets.ts";

assert(
  process.env.DATABASE_URL?.includes("/lux_test_"),
  "Use a disposable database.",
);
const HOSTED = "https://luxagent.dev";
type Message = { from: string; to: string[]; subject: string; text: string };
const requests: { key: string; message: Message }[] = [];
let refuse = false;
const provider = createServer((request, response) => {
  let body = "";
  request.on("data", (chunk) => (body += chunk));
  request.on("end", () => {
    if (!refuse)
      requests.push({
        key: String(request.headers["idempotency-key"]),
        message: JSON.parse(body) as Message,
      });
    response.writeHead(refuse ? 500 : 200, {
      "content-type": "application/json",
    });
    response.end("{}");
  });
});
await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
// The provider sends one email for each key.
const sent = () => new Set(requests.map(({ key }) => key)).size;
const providerKey = `email-key-${randomUUID()}`;
Object.assign(process.env, {
  LUX_RUNTIME: "local",
  APP_ORIGIN: HOSTED,
  LUX_CSRF_SECRET: randomBytes(32).toString("hex"),
  LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
  EMAIL_API_URL: `http://127.0.0.1:${(provider.address() as { port: number }).port}`,
  RESEND_API_KEY: providerKey,
  LUX_EMAIL_FROM: "Lux <alerts@lux.test>",
});
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const suffix = randomUUID().slice(0, 8);
const person = (name: string) => `user_${name}_${suffix}`;
const checks: string[] = [];
const clients: Client[] = [];

async function token(user: string, scopes = ["read", "write"]) {
  const value = `lux_${randomBytes(32).toString("base64url")}`;
  await pool.query(
    "INSERT INTO lux_customer_tokens(id,owner,name,token_hash,scopes,expires_at) VALUES($1,$2,'Feedback',$3,$4,now()+interval '1 hour')",
    [randomUUID(), `clerk:${user}`, digest(value), scopes],
  );
  return value;
}
async function connect(bearer: string) {
  const client = new Client({ name: "feedback-test", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${HOSTED}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${bearer}` } },
      fetch: async (input, init) => {
        const request = new Request(input, init);
        try {
          return await customerMCP(
            request,
            await authenticateCustomer(request),
          );
        } catch (error) {
          return failure(error);
        }
      },
    }),
  );
  clients.push(client);
  return client;
}
async function report(
  client: Client,
  body: Record<string, unknown>,
  workspace?: string,
) {
  const result = await client.callTool({
    name: "lux_post_feedback",
    arguments: { body, ...(workspace ? { workspace } : {}) },
  });
  const text = (result.content as { text: string }[])[0]!.text;
  assert(!text.includes(providerKey), "The provider key must stay private.");
  return { isError: !!result.isError, ...JSON.parse(text) };
}
async function browser(
  user: string,
  path: string,
  body: unknown,
  workspace?: string,
  headers: Record<string, string> = {},
) {
  const owner = `clerk:${user}`;
  const request = new Request(`${HOSTED}/api${path}`, {
    method: "POST",
    headers: {
      origin: HOSTED,
      "content-type": "application/json",
      "x-lux-csrf": csrf(workspace || owner),
      ...(workspace ? { "x-lux-workspace": workspace } : {}),
      ...headers,
    },
    body: JSON.stringify(body),
  });
  const response = await sessionRequest(request, owner, (buffered, store) =>
    hostedAPI(buffered, owner, undefined, store, {
      userId: user,
      email: `${user}@example.test`,
    }),
  ).catch(failure);
  return { status: response.status, data: await response.json() };
}
const bug = (message: string) => ({ kind: "bug", message });

try {
  await migrate(pool);
  const alice = person("alice");
  const agent = await connect(await token(alice));

  // A report from an agent that only has the MCP connection.
  const listed = (await agent.listTools()).tools.find(
    ({ name }) => name === "lux_post_feedback",
  );
  assert(listed, "The tool is listed.");
  assert.deepEqual(listed.inputSchema.required, ["body"]);
  assert(agent.getInstructions()?.includes("lux_post_feedback"));
  const store = new PostgresStore(`clerk:${alice}`, pool);
  const project = await store.insert(
    "project",
    projectSchema.parse({ name: "Shop", origin: "https://store.example" }),
  );
  const saved = await store.insert(
    "agent",
    agentSchema.parse({ projectId: project.id }),
  );
  const run = await store.insert("run", {
    agentId: saved.id,
    state: "completed",
    phase: "explore",
    actions: 0,
    deadline: Date.now(),
    snapshot: { project, agent: saved },
    startedAt: new Date().toISOString(),
    completedAt: new Date().toISOString(),
  } as any);
  const requestId = randomUUID();
  const first = {
    kind: "bug",
    message:
      "The run ended early.\r\nBcc: someone@example.test\nSubject: Hello\nAuthorization: Bearer target-login-token",
    runId: run.id,
    requestId,
  };
  const accepted = await report(agent, first);
  assert.equal(accepted.status, 202, JSON.stringify(accepted));
  assert.deepEqual(accepted.result, { sent: true });
  const { message } = requests[0]!;
  assert.deepEqual(message.to, ["support@luxagent.dev"]);
  assert.equal(message.subject, "Bug report about Lux");
  for (const part of [`clerk:${alice}`, run.id, requestId, "ended early"])
    assert(message.text.includes(part), `${part} is in the email`);
  assert(!message.text.includes("target-login-token"), message.text);
  checks.push("A report over MCP reaches support with what they need");

  assert.equal((await report(agent, first)).status, 202);
  assert.equal(sent(), 1);
  checks.push("Sending the same report again does not send a second email");

  const request = new Request(`${HOSTED}/api/v1/feedback`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${await token(alice)}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      kind: "feature_request",
      message: "Let me export runs as PDF.",
    }),
  });
  const access = await authenticateCustomer(request);
  const rest = await customerRequest(request, access, (buffered, shared) =>
    hostedAPI(buffered, access.owner, access, shared),
  );
  assert.equal(rest.status, 202);
  assert.equal(requests.at(-1)!.message.subject, "Feature request for Lux");
  checks.push("The REST API takes feature requests");

  // Refused input sends nothing.
  let before = sent();
  const bob = person("bob");
  const other = await connect(await token(bob));
  assert.equal(
    (await report(other, { ...bug("Look at this run."), runId: run.id }))
      .status,
    404,
  );
  for (const body of [
    { kind: "praise", message: "This is not a kind Lux takes." },
    bug("  short  "),
    bug("x".repeat(5001)),
    { ...bug("An unknown field is refused."), to: "me@example.test" },
  ])
    assert.equal((await report(other, body)).status, 400, JSON.stringify(body));
  const reader = await connect(await token(bob, ["read"]));
  assert(
    !(await reader.listTools()).tools.some(
      ({ name }) => name === "lux_post_feedback",
    ),
  );
  assert.equal((await report(reader, bug("Read-only token."))).status, 403);
  assert.equal(sent(), before);
  checks.push(
    "Other accounts' runs, bad input and read-only tokens send nothing",
  );

  // A company workspace: an operator may report, a viewer may not.
  const carol = person("carol");
  const acme = (await browser(carol, "/workspaces", { name: "Acme" })).data
    .owner as string;
  const member = async (name: string, role: string) => {
    const user = person(name);
    const invited = await browser(
      carol,
      "/workspace/invitations",
      { email: `${user}@example.test`, role },
      acme,
    );
    const joined = await browser(user, "/workspace/invitations/accept", {
      token: invited.data.token,
    });
    assert.equal(joined.status, 200, JSON.stringify(joined));
    return user;
  };
  const operator = await member("operator", "operator");
  const viewer = await member("viewer", "viewer");
  requests.length = 0;
  const reported = await browser(
    operator,
    "/feedback",
    bug("A report from a company workspace."),
    acme,
  );
  assert.equal(reported.status, 202, JSON.stringify(reported));
  assert(requests[0]!.message.text.includes(acme));
  assert(requests[0]!.message.text.includes(`clerk:${operator}`));
  assert.equal(
    (await browser(viewer, "/feedback", bug("From a viewer."), acme)).status,
    403,
  );
  assert.equal(sent(), 1);
  checks.push(
    "In a company workspace, operators can report and viewers cannot",
  );

  // The provider refuses: say so, and give the report back.
  const dave = person("dave");
  const unlucky = await connect(await token(dave));
  refuse = true;
  for (let index = 0; index < 11; index++) {
    const failed = await report(unlucky, bug(`Refused report ${index}.`));
    assert.equal(failed.status, 502, JSON.stringify(failed));
  }
  refuse = false;
  assert.equal((await report(unlucky, bug("It works again."))).status, 202);
  checks.push("A refused email is an error and does not use up a report");

  // The shared count fails after the person's own count is saved.
  const frank = person("frank");
  const interrupted = await connect(await token(frank));
  await pool.query(
    `CREATE FUNCTION refuse_shared_count() RETURNS trigger LANGUAGE plpgsql AS
       $$ BEGIN RAISE EXCEPTION 'count unavailable'; END $$`,
  );
  await pool.query(
    `CREATE TRIGGER refuse_shared_count BEFORE INSERT OR UPDATE ON lux_request_rates
       FOR EACH ROW WHEN (NEW.owner='feedback') EXECUTE FUNCTION refuse_shared_count()`,
  );
  before = sent();
  assert((await report(interrupted, bug("Not counted."))).status >= 500);
  await pool.query("DROP TRIGGER refuse_shared_count ON lux_request_rates");
  await pool.query("DROP FUNCTION refuse_shared_count");
  assert.equal(sent(), before);
  const { rows: own } = await pool.query(
    "SELECT count FROM lux_request_rates WHERE owner=$1",
    [`feedback:clerk:${frank}`],
  );
  assert.equal(Number(own[0].count), 0);
  checks.push("A database error does not use up a report");

  // One person, at once, from their own account and two workspaces.
  requests.length = 0;
  const erin = person("erin");
  const flood = await connect(await token(erin));
  const owned = await Promise.all(
    ["One", "Two"].map(
      async (name) =>
        (await browser(erin, "/workspaces", { name })).data.owner as string,
    ),
  );
  const service = await browser(
    erin,
    "/workspace/service-accounts",
    { name: "Reporter", role: "operator" },
    owned[0],
  );
  const issued = await browser(
    erin,
    `/workspace/service-accounts/${service.data.id}/tokens`,
    { name: "Reporter", scopes: ["read", "write"], expiresInDays: 1 },
    owned[0],
    { "idempotency-key": randomUUID() },
  );
  assert.equal(issued.status, 201, JSON.stringify(issued));
  const robot = await connect(issued.data.token);
  const results = await Promise.all(
    Array.from({ length: 16 }, (_, index) =>
      index % 2
        ? report(robot, bug(`Service report ${index}.`))
        : report(flood, bug(`Own report ${index}.`), owned[(index / 2) % 2]),
    ),
  );
  const statuses = results.map(({ status }) => status);
  assert.equal(statuses.filter((status) => status === 202).length, 10);
  assert.equal(statuses.filter((status) => status === 429).length, 6);
  assert.equal(sent(), 10);
  checks.push(
    "One person sends at most 10 reports a day, however they connect",
  );

  // Everyone together.
  before = 0;
  requests.length = 0;
  for (let index = 0; index < 40; index++) {
    const client = await connect(await token(person(`crowd${index}`)));
    const result = await report(client, bug("One of many reports."));
    assert([202, 429].includes(result.status), JSON.stringify(result));
    if (result.status === 202) before++;
    else assert.match(result.error, /support@luxagent\.dev/);
  }
  const { rows } = await pool.query(
    "SELECT count FROM lux_request_rates WHERE owner='feedback'",
  );
  assert(before < 40);
  assert.equal(sent(), before);
  assert.equal(rows.length, 1);
  assert.equal(Number(rows[0].count), 30);
  checks.push("Lux stops at 30 reports a day in total");

  // Another Lux server keeps its customers' text.
  await pool.query("DELETE FROM lux_request_rates");
  requests.length = 0;
  process.env.APP_ORIGIN = "https://lux.company.example";
  const elsewhere = await hostedAPI(
    new Request("https://lux.company.example/api/v1/feedback", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(bug("From a self-hosted server.")),
    }),
    access.owner,
    access,
    store,
  ).catch(failure);
  assert.equal(elsewhere.status, 409);
  assert.match((await elsewhere.json()).error, /support@luxagent\.dev/);
  assert.equal(sent(), 0);
  checks.push("A self-hosted server sends nothing to Lux");

  await mkdir("test-results/feedback", { recursive: true });
  await writeFile(
    "test-results/feedback/feedback.json",
    JSON.stringify(
      {
        command:
          "DATABASE_URL=<disposable PostgreSQL> node test/feedback-http.ts",
        checks,
        sampleEmail: message,
      },
      null,
      2,
    ),
  );
  console.log(checks.join("\n"));
} finally {
  await Promise.all(clients.map((client) => client.close()));
  provider.closeAllConnections();
  provider.close();
  await pool.end();
  await database().end();
}
