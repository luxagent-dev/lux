// Failure cases, written before the code:
// - Lux creates an invitation but emails nobody, or emails the wrong address.
// - The email link differs from the returned link, or does not let them join.
// - The provider fails, refuses or hangs, and the invitation is lost with it.
// - Lux has no email provider, and says it sent an email.
// - A refused or rolled-back invitation still sends an email.
// - A workspace name puts text, a link or a phone number of the sender's
//   choice in an email from Lux.
// - One person uses Lux to send unlimited email, from one or many workspaces,
//   through another administrator or a service account, or floods one address
//   by replacing its invitation or using its aliases. Transferring a workspace
//   resets its owner's limit. Simultaneous requests pass a limit together.
// - One person's skipped invitations use up the email everyone shares.
// - All accounts together send unlimited email.
// - The provider key reaches a customer response.
// Uses real HTTP handlers and PostgreSQL. Only the email provider is a fixture.
import "./clerk-accounts.ts";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { authenticateCustomer } from "../src/customer-access.ts";
import { hostedAPI, csrf, failure } from "../src/hosted-api.ts";
import { customerRequest, sessionRequest } from "../src/customer-requests.ts";

assert(
  process.env.DATABASE_URL?.includes("/lux_test_"),
  "Use a disposable database.",
);
type Message = { from: string; to: string[]; subject: string; text: string };
const sent: { authorization?: string; message: Message }[] = [];
let mode: "accept" | "refuse" | "hang" = "accept";
const provider = createServer((request, response) => {
  let body = "";
  request.on("data", (chunk) => (body += chunk));
  request.on("end", () => {
    sent.push({
      authorization: request.headers.authorization,
      message: JSON.parse(body) as Message,
    });
    if (mode === "hang") return;
    response.writeHead(mode === "accept" ? 200 : 422, {
      "content-type": "application/json",
    });
    response.end("{}");
  });
});
await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
const key = `email-key-${randomUUID()}`;
Object.assign(process.env, {
  LUX_RUNTIME: "local",
  APP_ORIGIN: "http://localhost:3100",
  LUX_CSRF_SECRET: randomBytes(32).toString("hex"),
  LUX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
  EMAIL_API_URL: `http://127.0.0.1:${(provider.address() as { port: number }).port}`,
  RESEND_API_KEY: key,
  LUX_EMAIL_FROM: "Lux <invites@lux.test>",
});
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const run = randomUUID().replaceAll("-", "").slice(0, 8);
const person = (name: string) => `user_${name}_${run}`;
const address = (name: string) => `${name}-${run}@example.test`;
const checks: string[] = [];
async function call(
  user: string,
  path: string,
  method = "GET",
  body?: unknown,
  workspace?: string,
  headers: Record<string, string> = {},
) {
  const owner = `clerk:${user}`;
  const request = new Request(`${process.env.APP_ORIGIN}/api${path}`, {
    method,
    headers: {
      origin: process.env.APP_ORIGIN!,
      "content-type": "application/json",
      "x-lux-csrf": csrf(workspace || owner),
      ...(workspace ? { "x-lux-workspace": workspace } : {}),
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  let response: Response;
  try {
    response = await sessionRequest(request, owner, (buffered, store) =>
      hostedAPI(buffered, owner, undefined, store, {
        userId: user,
        email: `${user}@example.test`,
      }),
    );
  } catch (error) {
    response = failure(error);
  }
  const text = await response.text();
  assert(!text.includes(key), "The provider key must stay on the server.");
  return { status: response.status, data: JSON.parse(text) };
}
const workspaceFor = async (user: string, name: string) =>
  (await call(user, "/workspaces", "POST", { name })).data.owner as string;
const invite = (user: string, workspace: string, email: string) =>
  call(
    user,
    "/workspace/invitations",
    "POST",
    { email, role: "viewer" },
    workspace,
  );

try {
  await migrate(pool);
  const alice = person("alice"),
    bob = person("bob");
  const acme = await workspaceFor(alice, "Acme\r\nTeam");

  const first = await invite(alice, acme, `${bob}@example.test`.toUpperCase());
  assert.equal(first.status, 201);
  assert.equal(first.data.emailed, true);
  assert.equal(sent.length, 1);
  const { message, authorization } = sent[0]!;
  assert.equal(authorization, `Bearer ${key}`);
  assert.equal(message.from, "Lux <invites@lux.test>");
  assert.deepEqual(message.to, [`${bob}@example.test`]);
  assert(!/[\r\n]/.test(message.subject), message.subject);
  assert(!/Acme|Team/.test(message.subject + message.text), message.text);
  assert.match(message.text, new RegExp(`${alice}@example\\.test`));
  assert.match(message.text, /viewer/);
  assert.match(message.text, /7 days/);
  assert(message.text.includes(first.data.inviteUrl));
  checks.push("One email to the invited address with the returned link");

  const link = message.text.match(/https?:\/\/\S+/)![0];
  const token = new URL(link).searchParams.get("workspaceInvite");
  assert.equal(
    (await call(bob, "/workspace/invitations/accept", "POST", { token }))
      .status,
    200,
  );
  checks.push("The emailed link joins the workspace");

  const before = sent.length;
  assert.equal((await invite(alice, acme, `${bob}@example.test`)).status, 409);
  assert.equal((await invite(alice, acme, "not-an-email")).status, 400);
  assert.equal(
    (await invite(bob, acme, address("denied"))).status,
    403,
    "A viewer cannot invite.",
  );
  assert.equal(sent.length, before);
  checks.push("Refused invitations send nothing");

  mode = "refuse";
  const refused = await invite(alice, acme, address("refused"));
  assert.equal(refused.status, 201);
  assert.equal(refused.data.emailed, false);
  assert.match(refused.data.inviteUrl, /workspaceInvite=/);
  mode = "hang";
  const started = Date.now();
  const hung = await invite(alice, acme, address("hung"));
  assert.equal(hung.status, 201);
  assert.equal(hung.data.emailed, false);
  assert(Date.now() - started < 15000);
  mode = "accept";
  checks.push("A failed or slow provider keeps the invitation and its link");

  const details = await call(alice, "/workspace", "GET", undefined, acme);
  assert.equal(details.data.emailsInvitations, true);
  assert.equal(details.data.invitations.length, 2);

  delete process.env.RESEND_API_KEY;
  const count = sent.length;
  const offline = await invite(alice, acme, address("offline"));
  assert.equal(offline.status, 201);
  assert.equal(offline.data.emailed, false);
  assert.equal(sent.length, count);
  assert.equal(
    (await call(alice, "/workspace", "GET", undefined, acme)).data
      .emailsInvitations,
    false,
  );
  process.env.RESEND_API_KEY = key;
  checks.push("Without a provider, Lux returns a link and says so");

  // One address, replaced from two workspaces by two people.
  const carol = person("carol"),
    dave = person("dave"),
    target = address("target");
  const one = await workspaceFor(carol, "One"),
    two = await workspaceFor(dave, "Two");
  const alias = (tag: string) => target.replace("@", `${tag}@`);
  const results = [];
  for (const [user, workspace, email] of [
    [carol, one, target],
    [carol, one, target],
    [dave, two, alias("+one")],
    [dave, two, alias("+two")],
    [dave, two, target.replace("target", "tar.get")],
  ] as const)
    results.push((await invite(user, workspace, email)).data.emailed);
  assert.deepEqual(results, [true, true, true, false, false]);
  checks.push(
    "One address and its aliases get at most 3 invitation emails a day",
  );

  // Everyone at once.
  const crowd = address("crowd");
  const racers = await Promise.all(
    Array.from({ length: 8 }, async (_, index) => {
      const user = person(`racer${index}`);
      return [user, await workspaceFor(user, "Race")] as const;
    }),
  );
  const race = await Promise.all(
    racers.map(([user, workspace]) => invite(user, workspace, crowd)),
  );
  assert.equal(race.filter((result) => result.data.emailed).length, 3);
  checks.push("Simultaneous invitations cannot pass a limit");

  // One person, across workspaces, canceling as they go.
  const erin = person("erin");
  const owned = [
    await workspaceFor(erin, "First"),
    await workspaceFor(erin, "Second"),
  ];
  let emailed = 0;
  for (let index = 0; index < 22; index++) {
    const workspace = owned[index % 2]!;
    const result = await invite(erin, workspace, address(`person${index}`));
    assert.equal(result.status, 201, result.data.error);
    if (result.data.emailed) emailed++;
    await call(
      erin,
      `/workspace/invitations/${result.data.id}`,
      "DELETE",
      undefined,
      workspace,
    );
  }
  assert.equal(emailed, 20);
  checks.push("One person sends at most 20 invitation emails a day");

  // The workspace owner's limit covers everyone who invites for them.
  const helper = person("helper");
  const helperInvite = await call(
    erin,
    "/workspace/invitations",
    "POST",
    { email: `${helper}@example.test`, role: "admin" },
    owned[0],
  );
  assert.equal(
    (
      await call(helper, "/workspace/invitations/accept", "POST", {
        token: helperInvite.data.token,
      })
    ).status,
    200,
  );
  const byHelper = await invite(helper, owned[0]!, address("by-helper"));
  assert.equal(byHelper.status, 201);
  assert.equal(byHelper.data.emailed, false);
  const service = await call(
    erin,
    "/workspace/service-accounts",
    "POST",
    { name: "Inviter", role: "admin" },
    owned[0],
  );
  const issued = await call(
    erin,
    `/workspace/service-accounts/${service.data.id}/tokens`,
    "POST",
    { name: "Inviter", scopes: ["read", "admin"], expiresInDays: 1 },
    owned[0],
    { "idempotency-key": randomUUID() },
  );
  assert.equal(issued.status, 201, issued.data.error);
  const serviceRequest = new Request(
    `${process.env.APP_ORIGIN}/api/v1/workspace/invitations`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${issued.data.token}`,
      },
      body: JSON.stringify({ email: address("by-service") }),
    },
  );
  const access = await authenticateCustomer(serviceRequest);
  const byService = await customerRequest(
    serviceRequest,
    access,
    (buffered, store) => hostedAPI(buffered, access.owner, access, store),
  );
  assert.equal(byService.status, 201);
  assert.equal((await byService.json()).emailed, false);
  checks.push("Other administrators and service accounts share that limit");

  // Giving the workspaces away does not reset what their owner sent.
  const details2 = await call(erin, "/workspace", "GET", undefined, owned[0]);
  const { id: memberId } = details2.data.members.find(
    (member: { actor: string }) => member.actor === `clerk:${helper}`,
  );
  assert.equal(
    (await call(erin, "/workspace/transfer", "POST", { memberId }, owned[0]))
      .status,
    200,
  );
  await pool.query("UPDATE lux_workspaces SET owner_actor=$2 WHERE owner=$1", [
    owned[1],
    `clerk:${helper}`,
  ]);
  const afterTransfer = await invite(
    erin,
    await workspaceFor(erin, "Fresh"),
    address("after-transfer"),
  );
  assert.equal(afterTransfer.status, 201);
  assert.equal(afterTransfer.data.emailed, false);
  checks.push("Transferring a workspace does not reset its owner's limit");

  // Invitations that were never emailed leave the shared limit alone.
  await pool.query(
    `INSERT INTO lux_workspace_invitations(id,owner,email,token_hash,created_by,expires_at,role)
     SELECT gen_random_uuid(),$1,'skipped'||n||'@example.test','skipped-'||$2||n,$3,now(),'viewer' FROM generate_series(1,200) n`,
    [owned[0], run, `clerk:${erin}`],
  );
  const grace = person("grace");
  assert.equal(
    (
      await invite(
        grace,
        await workspaceFor(grace, "Grace"),
        address("by-grace"),
      )
    ).data.emailed,
    true,
  );
  checks.push("Skipped invitations do not use up the shared limit");

  // Everyone together.
  await pool.query(
    `INSERT INTO lux_workspace_invitations(id,owner,email,token_hash,created_by,expires_at,role,emailed_at)
     SELECT gen_random_uuid(),$1,'bulk'||n||'@example.test','bulk-'||$2||n,'clerk:bulk'||n,now(),'viewer',now() FROM generate_series(1,100) n`,
    [acme, run],
  );
  const total = sent.length;
  const frank = person("frank");
  const capped = await invite(
    frank,
    await workspaceFor(frank, "Third"),
    address("capped"),
  );
  assert.equal(capped.status, 201);
  assert.equal(capped.data.emailed, false);
  assert.equal(sent.length, total);
  checks.push("Lux stops emailing at its total daily limit");

  await mkdir("test-results/enterprise", { recursive: true });
  await writeFile(
    "test-results/enterprise/workspace-invitation-email.json",
    JSON.stringify(
      {
        command:
          "DATABASE_URL=<disposable PostgreSQL> node test/workspace-invitation-email-http.ts",
        checks,
        sampleEmail: {
          ...message,
          text: message.text.replace(
            /workspaceInvite=\S+/,
            "workspaceInvite=…",
          ),
        },
      },
      null,
      2,
    ),
  );
  console.log(checks.join("\n"));
} finally {
  provider.closeAllConnections();
  provider.close();
  await pool.end();
  const { database } = await import("../src/postgres.ts");
  await database().end();
}
