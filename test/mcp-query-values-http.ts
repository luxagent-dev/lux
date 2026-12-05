import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { performanceDatabase } from "./performance-database.ts";
import { createHostedHTTPFixture } from "./hosted-http-fixture.ts";
import { digest } from "../src/secrets.ts";
// Failures: a query value never reaches the route; a user ID path value is
// dropped or not encoded; unknown query keys pass through; an agent edits
// another workspace without membership; an agent saves credentials without the
// credentials permission; an agent invites, resumes a deployment rule or
// disconnects Linear without the owner's approval.
const database = await performanceDatabase();
process.env.LUX_TEST_DATABASE_URL = database.url;
let app: Awaited<ReturnType<typeof createHostedHTTPFixture>> | undefined;
const clients: Client[] = [];
const checks: string[] = [];
try {
  app = await createHostedHTTPFixture();
  const ownerId = `user_token_journey_${randomUUID()}`;
  const memberId = `user_token_other_${randomUUID()}`;
  const owner = `clerk:${ownerId}`;
  const member = `clerk:${memberId}`;
  const token = async (tokenOwner: string, scopes: string[]) => {
    const value = `lux_${randomBytes(32).toString("base64url")}`;
    await app!.pool.query(
      "INSERT INTO lux_customer_tokens(id,owner,name,token_hash,scopes,expires_at) VALUES($1,$2,'Query values fixture',$3,$4,now()+interval '1 hour')",
      [randomUUID(), tokenOwner, digest(value), scopes],
    );
    return value;
  };
  const connect = async (bearer: string) => {
    const client = new Client({ name: "query-values-fixture", version: "1" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(app!.origin + "/mcp"), {
        requestInit: { headers: { authorization: `Bearer ${bearer}` } },
      }),
    );
    clients.push(client);
    return client;
  };
  const call = async (
    client: Client,
    name: string,
    args: Record<string, unknown> = {},
  ) => {
    const result = await client.callTool({ name, arguments: args });
    const content = result.content as { type: string; text?: string }[];
    const parsed = JSON.parse(content[0]?.text || "null");
    return { isError: !!result.isError, ...parsed };
  };
  const key = () => randomUUID().replaceAll("-", "");
  const ownerAgent = await connect(
    await token(owner, ["read", "write", "cleanup"]),
  );
  const memberAgent = await connect(
    await token(member, ["read", "write", "cleanup"]),
  );

  const tools = (await ownerAgent.listTools()).tools;
  const tool = (name: string) => {
    const found = tools.find((entry) => entry.name === name);
    assert(found, `${name} is listed`);
    return found;
  };
  const removeMember = tool("lux_delete_findings_team_members_by_user_id");
  assert.deepEqual(removeMember.inputSchema.required, ["userId"]);
  assert(removeMember.inputSchema.properties?.query);
  assert(tool("lux_post_findings_team_invites").inputSchema.properties?.query);
  assert.deepEqual(
    tool("lux_get_deployments_github_repositories").inputSchema.required,
    ["query"],
  );
  for (const name of [
    "lux_post_findings_team_leave",
    "lux_delete_findings_team_invites_by_id",
    "lux_get_integrations_linear_teams",
    "lux_get_integrations_linear_issues",
    "lux_get_deployments_github",
    "lux_put_deployments_github_rules_by_id",
    "lux_delete_deployments_github_rules_by_id",
    "lux_post_quickstart_plan",
    "lux_post_quickstart_approve",
    "lux_get_reviews_media",
  ])
    tool(name);
  checks.push("New routes are listed with query and user ID inputs");

  // Invitations wait for the owner's approval, then return the link to share.
  const inviteArgs = {
    body: { email: "Teammate@Example.test" },
    idempotencyKey: key(),
  };
  const asked = await call(
    ownerAgent,
    "lux_post_findings_team_invites",
    inviteArgs,
  );
  assert.equal(asked.status, 403, JSON.stringify(asked));
  assert.equal(asked.result.approval.action, "team.invite");
  await app.pool.query(
    "UPDATE lux_action_approvals SET decision='approved',decided_at=now() WHERE id=$1",
    [asked.result.approval.id],
  );
  const invite = await call(
    ownerAgent,
    "lux_post_findings_team_invites",
    inviteArgs,
  );
  assert(!invite.isError, JSON.stringify(invite));
  assert.equal(invite.result.email, "teammate@example.test");
  assert.match(invite.result.inviteUrl, /\/finding-invite\?token=/);
  const cancelled = await call(
    ownerAgent,
    "lux_delete_findings_team_invites_by_id",
    { id: invite.result.id },
  );
  assert(!cancelled.isError, JSON.stringify(cancelled));
  checks.push(
    "An approved agent invites a teammate and cancels the invitation",
  );

  // A query value selects another workspace for its member.
  await app.pool.query(
    "INSERT INTO lux_finding_team_members(owner,user_id,email,role) VALUES($1,$2,$3,'admin')",
    [owner, memberId, "member@example.test"],
  );
  const ownWorkflow = await call(memberAgent, "lux_get_findings_workflow");
  const sharedWorkflow = await call(memberAgent, "lux_get_findings_workflow", {
    query: { workspaceOwner: owner },
  });
  assert(!sharedWorkflow.isError, JSON.stringify(sharedWorkflow));
  const saved = await call(memberAgent, "lux_put_findings_workflow", {
    query: { workspaceOwner: owner },
    body: {
      states: [
        ...sharedWorkflow.result.states,
        { key: "waiting", name: "Waiting", category: "open" },
      ],
    },
  });
  assert(!saved.isError, JSON.stringify(saved));
  const ownerWorkflow = await call(ownerAgent, "lux_get_findings_workflow");
  assert(
    ownerWorkflow.result.states.some(
      (state: { name: string }) => state.name === "Waiting",
    ),
  );
  assert(
    !ownWorkflow.result.states.some(
      (state: { name: string }) => state.name === "Waiting",
    ),
  );
  checks.push("A workspace query value edits the shared queue, not your own");

  const unknownQuery = await call(memberAgent, "lux_get_findings_workflow", {
    query: { workspaceOwner: owner, extra: "1" },
  });
  assert(unknownQuery.isError);
  const stranger = await call(ownerAgent, "lux_get_findings_workflow", {
    query: { workspaceOwner: `clerk:user_token_other_${randomUUID()}` },
  });
  assert.equal(stranger.status, 403);
  checks.push("Unknown query keys and other workspaces are refused");

  const left = await call(memberAgent, "lux_post_findings_team_leave", {
    query: { workspaceOwner: owner },
    body: {},
    idempotencyKey: key(),
  });
  assert(!left.isError, JSON.stringify(left));
  await app.pool.query(
    "INSERT INTO lux_finding_team_members(owner,user_id,email,role) VALUES($1,$2,$3,'member')",
    [owner, memberId, "member@example.test"],
  );
  const removed = await call(
    ownerAgent,
    "lux_delete_findings_team_members_by_user_id",
    { userId: memberId },
  );
  assert(!removed.isError, JSON.stringify(removed));
  const remaining = await app.pool.query(
    "SELECT 1 FROM lux_finding_team_members WHERE owner=$1 AND user_id=$2",
    [owner, memberId],
  );
  assert.equal(remaining.rowCount, 0);
  const badUser = await call(
    ownerAgent,
    "lux_delete_findings_team_members_by_user_id",
    { userId: "../account" },
  );
  assert(badUser.isError);
  checks.push("A member leaves; an admin removes a member by user ID");

  // Quickstart: plan saves nothing; saving credentials needs that permission.
  const plan = await call(ownerAgent, "lux_post_quickstart_plan", {
    body: { prompt: "Test signup on https://quickstart.example.test" },
  });
  assert(!plan.isError, JSON.stringify(plan));
  assert.equal(plan.result.project.origin, "https://quickstart.example.test");
  const projects = await app.pool.query(
    "SELECT count(*)::int AS n FROM lux_records WHERE owner=$1 AND kind='project'",
    [owner],
  );
  assert.equal(projects.rows[0].n, 0);
  const withSecret = await call(ownerAgent, "lux_post_quickstart_approve", {
    body: {
      project: plan.result.project,
      agent: plan.result.agent,
      credentials: [{ name: "LUX_SECRET", value: "x" }],
    },
    idempotencyKey: key(),
  });
  assert.equal(withSecret.status, 403);
  const approved = await call(ownerAgent, "lux_post_quickstart_approve", {
    body: {
      project: plan.result.project,
      agent: plan.result.agent,
      credentials: [],
    },
    idempotencyKey: key(),
  });
  assert(!approved.isError, JSON.stringify(approved));
  checks.push(
    "Quickstart plan saves nothing; approval needs credentials scope",
  );

  // Deployment settings: read and pause, never resume or disconnect.
  const deployments = await call(ownerAgent, "lux_get_deployments_github");
  assert(!deployments.isError, JSON.stringify(deployments));
  const agents = await call(ownerAgent, "lux_get_agents");
  const agentList = agents.result.agents ?? agents.result;
  assert(agentList[0]?.id, JSON.stringify(agents));
  const ruleId = randomUUID();
  await app.pool.query(
    "INSERT INTO lux_github_installations(owner,installation_id,account_login,github_user_id,access_box) VALUES($1,7,'fixture-org',7,'unused')",
    [owner],
  );
  await app.pool.query(
    "INSERT INTO lux_deployment_rules(id,owner,installation_id,repository_id,repository_name,agent_id,enabled) VALUES($1,$2,7,7,'fixture-org/app',$3,false)",
    [ruleId, owner, agentList[0].id],
  );
  const resume = await call(
    ownerAgent,
    "lux_put_deployments_github_rules_by_id",
    { id: ruleId, body: { enabled: true } },
  );
  assert.equal(resume.status, 403);
  assert.equal(resume.result.approval.action, "deployment.rule");
  const pause = await call(
    ownerAgent,
    "lux_put_deployments_github_rules_by_id",
    {
      id: randomUUID(),
      body: { enabled: false },
    },
  );
  assert.equal(pause.status, 404);
  checks.push("Agents read deployment settings and pause; resuming waits");

  // Linear reads reach the integration; disconnect stays in the browser.
  const teams = await call(ownerAgent, "lux_get_integrations_linear_teams");
  assert.notEqual(teams.status, 403, JSON.stringify(teams));
  const disconnect = await fetch(app.origin + "/api/v1/integrations/linear", {
    method: "DELETE",
    headers: {
      authorization: `Bearer ${await token(owner, ["read", "cleanup"])}`,
    },
  });
  assert.equal(disconnect.status, 403);
  assert.equal(
    ((await disconnect.json()) as { approval: { action: string } }).approval
      .action,
    "linear.disconnect",
  );
  checks.push("Linear reads are open to agents; disconnect waits");

  await mkdir("test-results/mcp-query-values", { recursive: true });
  await writeFile(
    "test-results/mcp-query-values/http-receipt.json",
    JSON.stringify(
      {
        passed: true,
        synthetic: true,
        productionServer: true,
        command: "node test/mcp-query-values-http.ts",
        checks,
      },
      null,
      2,
    ),
  );
  console.log(checks.join("\n"));
} finally {
  for (const client of clients) await client.close();
  await app?.close();
  await database.close();
}
