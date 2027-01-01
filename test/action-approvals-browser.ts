import { middayTimeZone } from "./midday-time-zone.ts";
import { installLinearFixture } from "./linear-fixture.ts";
import { openSetting } from "./settings-page.ts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { chromium, type Page } from "playwright";
import { clerkBuildFixture } from "./clerk-build-fixture.ts";
import { createHostedHTTPFixture } from "./hosted-http-fixture.ts";
import { performanceDatabase } from "./performance-database.ts";
import { reviewUnmeasuredContrast } from "./ui-contrast.ts";
import { auditAccountPage } from "./account-page-audit.ts";
import { checkPage } from "./ui-audit.ts";
import { digest } from "../src/secrets.ts";
// Failures: an agent takes a sensitive action without approval; an agent or a
// forged form approves its own request; one approval is used twice; a failed
// action spends its approval; a standing approval reaches another email
// domain, another agent, or survives being turned off; an agent creates a
// token with more access than it has; someone accepts an invitation for an
// email they do not own; repeated calls flood the owner with requests; an
// hourly limit is skipped. On the page: the question leaves out what the owner
// needs to decide; a longer approval is chosen by default; a standing approval
// reads as if it ends in an hour, or as if it still works after it is turned
// off; a request that is used, denied, expired or someone else's can still be
// approved; a small phone scrolls sideways.
const output = "test-results/action-approvals";
await mkdir(output, { recursive: true });
const database = await performanceDatabase();
process.env.LUX_TEST_DATABASE_URL = database.url;
let app: Awaited<ReturnType<typeof createHostedHTTPFixture>> | undefined;
const browser = await chromium.launch();
const clients: Client[] = [];
const checks: string[] = [];
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
let releaseSDK!: () => void;
const externalSDK = new Promise<void>((resolve) => {
  releaseSDK = resolve;
});
try {
  app = await createHostedHTTPFixture();
  const { origin, pool } = app;
  const ownerId = `user_token_journey_${randomUUID()}`;
  const owner = `clerk:${ownerId}`;
  const inviteeUuid = randomUUID();
  const inviteeId = `user_token_email_${inviteeUuid}`;
  const inviteeEmail = `${inviteeUuid}@example.test`;
  const token = async (tokenOwner: string, scopes: string[], name: string) => {
    const value = `lux_${randomBytes(32).toString("base64url")}`;
    await pool.query(
      "INSERT INTO lux_customer_tokens(id,owner,name,token_hash,scopes,expires_at) VALUES($1,$2,$3,$4,$5,now()+interval '1 hour')",
      [randomUUID(), tokenOwner, name, digest(value), scopes],
    );
    return value;
  };
  const connect = async (bearer: string) => {
    const client = new Client({ name: "approvals-fixture", version: "1" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(origin + "/mcp"), {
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
    // HTTP results arrive as {status, result}; thrown errors as {status, error}.
    return {
      isError: !!result.isError,
      status: parsed.status,
      result: parsed.result,
      approval: parsed.result?.approval,
      error: parsed.result?.error ?? parsed.error,
    };
  };
  const key = () => randomUUID().replaceAll("-", "");
  const scopes = ["read", "write", "cleanup", "credentials"];
  const agent = await connect(await token(owner, scopes, "Release helper"));
  const otherAgent = await connect(await token(owner, scopes, "Other helper"));
  const invite = (client: Client, email: string) =>
    call(client, "lux_post_findings_team_invites", {
      body: { email },
      idempotencyKey: key(),
    });
  const clerk = clerkBuildFixture();
  const signedIn = async (sub: string) => {
    const context = await browser.newContext({
      deviceScaleFactor: 2,
      timezoneId: middayTimeZone(),
    });
    await context.route(`${clerk.issuer}/**`, async (route) => {
      await externalSDK;
      await route.abort();
    });
    // Read before the session is signed. Clerk sends a browser to its own site
    // when the session is older than this.
    const signedInAt = String(Math.floor(Date.now() / 1000));
    await context.addCookies([
      {
        name: "__session",
        value: app!.token(sub),
        url: origin,
        httpOnly: true,
        sameSite: "Lax",
      },
      {
        name: "__client_uat",
        value: signedInAt,
        url: origin,
      },
    ]);
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    return { context, page, errors };
  };
  // `show` scrolls the part under test into view, so a scroll container never
  // clips a button through its label at the audited position.
  const audit = async (page: Page, name: string, show?: string) => {
    for (const width of [390, 1440]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      if (show)
        await page
          .getByRole("heading", { name: show, exact: true })
          .evaluate((el) => el.scrollIntoView({ block: "start" }));
      for (const colorScheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme });
        if (name === "agent-access")
          await page.waitForFunction(
            (mode) => document.documentElement.dataset.mode === mode,
            colorScheme,
          );
        const report = await checkPage(page, policy);
        const file = `${output}/${name}-${width}-${colorScheme}`;
        // The checker sees the active tab's animated background as an
        // overlap. Measure the rendered tab and retain the raw report too.
        const measured = [];
        const remaining = new Set(report.findings);
        for (const finding of report.findings) {
          if (
            name !== "agent-access" ||
            width !== 390 ||
            finding.rule !== "text-contrast" ||
            finding.status !== "unresolved" ||
            !finding.actual.includes("overlapped")
          )
            continue;
          const tab = page.locator(finding.selector);
          if (
            !(await tab.evaluate((el) =>
              el.matches(
                '.arc-sections a[href="#workspace/agent-access"][aria-current="page"]:has(> .settings-indicator)',
              ),
            ))
          )
            continue;
          const proof = await reviewUnmeasuredContrast(page, [finding]);
          assert.equal(proof.length, 1);
          assert(proof[0]!.ratio >= finding.requiredContrastRatio);
          measured.push(...proof);
          remaining.delete(finding);
        }
        await writeFile(
          `${file}.json`,
          JSON.stringify({ ...report, measured }, null, 2),
        );
        await page.screenshot({ path: `${file}.png`, fullPage: true });
        assert.deepEqual([...remaining], [], `${name} ${width} ${colorScheme}`);
      }
    }
    await page.setViewportSize({ width: 1440, height: 900 });
  };
  const auditApproval = async (page: Page, name: string) => {
    await auditAccountPage(page, policy, `${output}/${name}`);
    await page.setViewportSize({ width: 320, height: 640 });
    assert.equal(
      await page.evaluate(
        () => document.documentElement.scrollWidth - innerWidth,
      ),
      0,
      `${name} scrolls sideways at 320px`,
    );
    await page.setViewportSize({ width: 1440, height: 900 });
  };
  const openApproval = async (page: Page, url: string, title: string) => {
    await page.goto(url, { waitUntil: "domcontentloaded" });
    await page.getByRole("heading", { name: title, exact: true }).waitFor();
  };
  const decide = async (
    page: Page,
    url: string,
    decision: "Approve" | "Deny",
    duration?: string,
  ) => {
    await page.goto(url, { waitUntil: "domcontentloaded" });
    await page.locator("#approval-title").waitFor();
    if (duration) await page.getByRole("combobox").selectOption(duration);
    await page.getByRole("button", { name: decision, exact: true }).click();
    await page.getByRole("status").waitFor();
  };

  // 1. The first call asks for approval; repeating it reuses the request.
  const first = await invite(agent, "Ana@Example.test");
  assert.equal(first.status, 403, JSON.stringify(first));
  assert.match(first.error, /approve this at http/);
  const approvalUrl = first.approval.url as string;
  assert.equal(approvalUrl, `${origin}/approve/${first.approval.id}`);
  const again = await invite(agent, "Ana@Example.test");
  assert.equal(again.approval.id, first.approval.id);
  const pendingInvites = await pool.query(
    "SELECT count(*)::int AS n FROM lux_finding_team_invites WHERE owner=$1",
    [owner],
  );
  assert.equal(pendingInvites.rows[0].n, 0);
  const status = await call(agent, "lux_get_approvals_requests_by_id", {
    id: first.approval.id,
  });
  assert.equal(status.result.state, "pending");
  checks.push("An agent's invitation waits for approval; repeats reuse it");

  // 2. Neither the agent nor a forged form can decide.
  const forged = await fetch(`${origin}/approve/decision`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      origin,
      authorization: `Bearer ${await token(owner, scopes, "Forger")}`,
    },
    body: new URLSearchParams({
      id: first.approval.id,
      decision: "approve",
      csrf: "x",
    }),
    redirect: "manual",
  });
  assert.equal(forged.status, 403);
  const signedInForged = await fetch(`${origin}/approve/decision`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      ...app.headers(ownerId),
    },
    body: new URLSearchParams({
      id: first.approval.id,
      decision: "approve",
      csrf: "not-the-page-value",
    }),
    redirect: "manual",
  });
  assert.equal(signedInForged.status, 403);
  checks.push("Only the owner's signed-in approval page can decide");

  // 3. The owner reviews the exact request and approves it once.
  const ownerBrowser = await signedIn(ownerId);
  const page = ownerBrowser.page;
  await openApproval(page, approvalUrl, "Invite ana@example.test?");
  assert(await page.getByText("Requested by Release helper").isVisible());
  assert(await page.getByText("Your queue", { exact: true }).isVisible());
  assert.equal(
    await page.getByRole("link", { name: /Get started|Sign in/ }).count(),
    0,
    "Someone who is signed in isn't asked to sign up.",
  );
  await page.getByText(/^Expires at \d+:\d\d [AP]M$/).waitFor();
  const duration = page.getByRole("combobox", {
    name: "Allow Release helper to invite people at @example.test as members",
    exact: true,
  });
  assert.equal(await duration.inputValue(), "once");
  assert.deepEqual(await duration.locator("option").allTextContents(), [
    "Only this time",
    "For 1 hour",
    "For 24 hours",
    "Until I turn it off",
  ]);
  await auditApproval(page, "invite-pending");
  await page.getByRole("button", { name: "Approve", exact: true }).click();
  await page.getByRole("heading", { name: "Approved", exact: true }).waitFor();
  await page
    .getByText(
      /^Release helper continues by itself if it’s waiting\. If it doesn’t, ask it to continue before \d+:\d\d [AP]M\.$/,
    )
    .waitFor();
  await auditApproval(page, "invite-approved");
  const otherRetry = await invite(otherAgent, "Ana@Example.test");
  assert.equal(otherRetry.status, 403);
  assert.notEqual(otherRetry.approval.id, first.approval.id);
  const done = await invite(agent, "Ana@Example.test");
  assert(!done.isError, JSON.stringify(done));
  assert.equal(done.result.email, "ana@example.test");
  const reused = await invite(agent, "Ana@Example.test");
  assert.equal(reused.status, 403);
  assert.notEqual(reused.approval.id, first.approval.id);
  await openApproval(page, approvalUrl, "Approval used");
  assert.equal(await page.getByRole("button", { name: "Approve" }).count(), 0);
  checks.push("One approval runs one request for the agent that asked");

  // 4. A failed action gives its approval back.
  await pool.query(
    "INSERT INTO lux_finding_team_members(owner,user_id,email,role) VALUES($1,'user_existing','member@example.test','member')",
    [owner],
  );
  const member = await invite(agent, "member@example.test");
  await decide(page, member.approval.url, "Approve");
  assert.equal((await invite(agent, "member@example.test")).status, 409);
  const kept = await pool.query(
    "SELECT used_at FROM lux_action_approvals WHERE id=$1",
    [member.approval.id],
  );
  assert.equal(kept.rows[0].used_at, null);
  assert.equal((await invite(agent, "member@example.test")).status, 409);
  checks.push("A failed action does not spend its approval");

  // 5. A standing approval covers one email domain for one agent.
  const standing = await invite(agent, "bo@example.test");
  await page.goto(standing.approval.url, { waitUntil: "domcontentloaded" });
  await page.locator("#approval-title").waitFor();
  await page.getByRole("combobox").selectOption("For 24 hours");
  await page.getByRole("button", { name: "Approve", exact: true }).click();
  const standingText = page.getByText(
    /^Release helper can invite people at @example\.test as members until \w+ \d+ at \d+:\d\d [AP]M\. It continues by itself if it’s waiting\.$/,
  );
  await standingText.waitFor();
  await auditApproval(page, "standing-approved");
  // The request's own hour passes; the standing approval goes on.
  await pool.query(
    "UPDATE lux_action_approvals SET expires_at=now()-interval '1 minute' WHERE id=$1",
    [standing.approval.id],
  );
  await page.reload({ waitUntil: "domcontentloaded" });
  await standingText.waitFor();
  assert(!(await invite(agent, "bo@example.test")).isError);
  assert(!(await invite(agent, "cy@example.test")).isError);
  assert.equal((await invite(agent, "cy@elsewhere.test")).status, 403);
  assert.equal((await invite(otherAgent, "di@example.test")).status, 403);
  const listed = await call(agent, "lux_get_approvals");
  const grant = listed.result.grants.find(
    (row: { summary: string }) =>
      row.summary === "Invite people at @example.test as members",
  );
  assert(grant, JSON.stringify(listed));
  checks.push("A standing approval stays within its domain and agent");

  // 6. The owner sees and turns off standing approvals in Agent access.
  await page.goto(origin, { waitUntil: "domcontentloaded" });
  await openSetting(page, "Agent access");
  await page
    .getByRole("heading", { name: "Standing approvals", exact: true })
    .waitFor();
  await page
    .getByRole("heading", {
      name: "Invite people at @example.test as members",
    })
    .waitFor();
  await page
    .getByRole("heading", { name: "Waiting for approval", exact: true })
    .waitFor();
  await audit(page, "agent-access", "Standing approvals");
  await page.getByRole("button", { name: "Turn off", exact: true }).click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "Turn off", exact: true })
    .click();
  await page
    .getByRole("heading", { name: "Standing approvals", exact: true })
    .waitFor({ state: "detached" });
  assert.equal((await invite(agent, "ed@example.test")).status, 403);
  await openApproval(page, standing.approval.url, "This approval ended");
  checks.push("Agent access lists standing approvals and turns them off");

  // 7. A denied request stays denied; a token never exceeds its creator.
  const tokenRequest = await call(agent, "lux_post_tokens", {
    body: { name: "CI", scopes: ["read"], expiresInDays: 7 },
    idempotencyKey: key(),
  });
  assert.equal(tokenRequest.status, 403);
  await openApproval(page, tokenRequest.approval.url, "Create an API token?");
  assert.equal(await page.getByRole("combobox").count(), 0);
  for (const fact of ["CI", "In 7 days"])
    assert(await page.getByText(fact, { exact: true }).isVisible());
  await auditApproval(page, "token-pending");
  await page.getByRole("button", { name: "Deny", exact: true }).click();
  await page.getByRole("heading", { name: "Denied", exact: true }).waitFor();
  await auditApproval(page, "token-denied");
  const denied = await call(agent, "lux_get_approvals_requests_by_id", {
    id: tokenRequest.approval.id,
  });
  assert.equal(denied.result.state, "denied");
  const after = await call(agent, "lux_post_tokens", {
    body: { name: "CI", scopes: ["read"], expiresInDays: 7 },
    idempotencyKey: key(),
  });
  assert.notEqual(after.approval.id, tokenRequest.approval.id);
  const wider = await call(agent, "lux_post_tokens", {
    body: { name: "Runner", scopes: ["run"], expiresInDays: 7 },
    idempotencyKey: key(),
  });
  assert.equal(wider.status, 403);
  assert.equal(wider.approval, undefined);
  await decide(page, after.approval.url, "Approve");
  const created = await call(agent, "lux_post_tokens", {
    body: { name: "CI", scopes: ["read"], expiresInDays: 7 },
    idempotencyKey: key(),
  });
  assert(!created.isError, JSON.stringify(created));
  assert.match(created.result.token, /^lux_/);
  checks.push("Denials stick; tokens stay within the agent's permissions");

  const disconnect = await call(agent, "lux_delete_integrations_linear");
  assert.equal(disconnect.status, 403, JSON.stringify(disconnect));
  await openApproval(page, disconnect.approval.url, "Disconnect Linear?");
  await auditApproval(page, "linear-pending");

  // 8. Only the invited person can approve joining a queue.
  const joinInvite = await call(agent, "lux_post_findings_team_invites", {
    body: { email: inviteeEmail },
    idempotencyKey: key(),
  });
  await decide(page, joinInvite.approval.url, "Approve");
  const created2 = await call(agent, "lux_post_findings_team_invites", {
    body: { email: inviteeEmail },
    idempotencyKey: key(),
  });
  const inviteToken = new URL(created2.result.inviteUrl).searchParams.get(
    "token",
  )!;
  const ownerJoin = await call(agent, "lux_post_findings_team_invites_accept", {
    body: { token: inviteToken },
    idempotencyKey: key(),
  });
  await page.goto(ownerJoin.approval.url, { waitUntil: "domcontentloaded" });
  await page
    .getByText(`Sign in with ${inviteeEmail} to accept this invitation.`)
    .waitFor();
  assert.equal(
    await page.getByRole("button", { name: "Approve", exact: true }).count(),
    0,
  );
  await auditApproval(page, "join-blocked");
  const inviteeAgent = await connect(
    await token(`clerk:${inviteeId}`, ["read", "write"], "Invitee helper"),
  );
  const join = await call(
    inviteeAgent,
    "lux_post_findings_team_invites_accept",
    {
      body: { token: inviteToken },
      idempotencyKey: key(),
    },
  );
  assert.equal(join.status, 403);
  const invitee = await signedIn(inviteeId);
  await decide(invitee.page, join.approval.url, "Approve");
  const joined = await call(
    inviteeAgent,
    "lux_post_findings_team_invites_accept",
    { body: { token: inviteToken }, idempotencyKey: key() },
  );
  assert(!joined.isError, JSON.stringify(joined));
  assert.equal(joined.result.workspaceOwner, owner);
  checks.push("Only the invited person can approve joining a queue");

  // An issue request shows the exact draft or the issue being linked. Stop
  // at the browser decision, without retrying a write against a tracker.
  const linear = await installLinearFixture({ owner, pool });
  linear.restore();
  const project = randomUUID(),
    findingId = randomUUID();
  await pool.query(
    "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'project',$2,$3),($1,'finding',$4,$5)",
    [
      owner,
      project,
      { id: project, name: "Checkout" },
      findingId,
      {
        id: findingId,
        projectId: project,
        runId: randomUUID(),
        status: "confirmed",
        severity: "high",
        createdAt: new Date().toISOString(),
      },
    ],
  );
  await pool.query(
    `INSERT INTO lux_issue_routes(owner,project_id,actor,tracker,destination,label,connection,mode,revision)
     SELECT owner,$2,owner,'linear',$3,$4,routing_id::text,'manual',gen_random_uuid()
     FROM lux_linear_connections WHERE owner=$1`,
    [owner, project, linear.team.id, linear.team.name],
  );
  await pool.query(
    `INSERT INTO lux_issue_access(owner,project_id,access_id,revision)
     SELECT r.owner,r.project_id,t.id,r.revision FROM lux_issue_routes r
     JOIN lux_customer_tokens t ON t.owner=r.owner WHERE r.owner=$1 AND r.project_id=$2 AND t.name='Release helper'`,
    [owner, project],
  );
  const preview = await call(agent, "lux_post_projects_by_id_issue_preview", {
    id: project,
    body: { findingId },
  });
  assert.equal(preview.status, 200, JSON.stringify(preview));
  for (const issueId of [undefined, linear.existing.id]) {
    const pending = await call(agent, "lux_post_projects_by_id_issue", {
      id: project,
      body: { findingId, preview: preview.result.preview, issueId },
      idempotencyKey: key(),
    });
    assert.equal(pending.status, 403, JSON.stringify(pending));
    await page.goto(pending.approval.url, { waitUntil: "domcontentloaded" });
    await page
      .getByRole("heading", {
        name: issueId ? "Link a Linear issue" : "Create an issue",
        exact: true,
      })
      .waitFor();
    assert.equal(await page.getByRole("radio").count(), 0);
    assert.equal(await page.getByRole("combobox").count(), 0);
    assert.equal(
      await page.locator('input[name="duration"]').inputValue(),
      "once",
    );
    assert(await page.getByText(linear.team.name, { exact: true }).isVisible());
    if (issueId)
      assert(await page.getByText(issueId, { exact: true }).isVisible());
    else
      assert.equal(
        await page
          .getByRole("link", {
            name: preview.result.issue.sourceUrl,
            exact: true,
          })
          .getAttribute("href"),
        preview.result.issue.sourceUrl,
      );
    const approve = page.getByRole("button", {
      name: "Approve once",
      exact: true,
    });
    assert(await approve.isVisible());
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      await auditApproval(
        page,
        (issueId ? "link-issue-" : "create-issue-") + colorScheme,
      );
    }
    await (
      issueId
        ? page.getByRole("button", { name: "Deny", exact: true })
        : approve
    ).click();
    await page.getByRole("status").waitFor();
    await page
      .getByRole("heading", {
        name: issueId ? "Denied" : "Approved",
        exact: true,
      })
      .waitFor();
    assert.match(
      await page.getByRole("status").innerText(),
      issueId ? /Link a Linear issue/ : /Create an issue/,
    );
  }
  checks.push(
    "Issue creation and linking show different facts and a one-time decision",
  );

  // 9. Hourly limits apply before approval; waiting requests are capped.
  await pool.query(
    "INSERT INTO lux_action_uses(id,owner,action) SELECT gen_random_uuid(),$1,'webhook.test' FROM generate_series(1,5)",
    [owner],
  );
  const limited = await call(agent, "lux_post_account_webhook_test", {
    body: {},
    idempotencyKey: key(),
  });
  assert.equal(limited.status, 429);
  let floodedStatus = 0;
  for (let index = 0; index < 25 && floodedStatus !== 429; index++)
    floodedStatus = (await invite(agent, `flood${index}@flood.test`)).status;
  assert.equal(floodedStatus, 429);
  const waiting = await pool.query(
    "SELECT count(*)::int AS n FROM lux_action_approvals WHERE owner=$1 AND decision IS NULL AND expires_at>now()",
    [owner],
  );
  assert.equal(waiting.rows[0].n, 20);
  const late = await pool.query(
    `UPDATE lux_action_approvals SET expires_at=now()-interval '1 minute' WHERE id=(
       SELECT id FROM lux_action_approvals WHERE owner=$1 AND decision IS NULL AND expires_at>now() LIMIT 1)
     RETURNING id`,
    [owner],
  );
  await openApproval(
    page,
    `${origin}/approve/${late.rows[0].id}`,
    "This request expired",
  );
  assert.equal(await page.getByRole("button", { name: "Approve" }).count(), 0);
  await auditApproval(page, "expired");
  await openApproval(
    page,
    `${origin}/approve/${randomUUID()}`,
    "Request not found",
  );
  await auditApproval(page, "missing");
  checks.push("Hourly limits and the waiting-request cap hold");
  checks.push(
    "Used, denied, ended, expired and unknown requests offer nothing",
  );

  assert.deepEqual(ownerBrowser.errors, []);
  assert.deepEqual(invitee.errors, []);
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify(
      {
        passed: true,
        synthetic: true,
        productionServer: true,
        command: "node test/action-approvals-browser.ts",
        viewports: [320, 390, 1440],
        checks,
      },
      null,
      2,
    ),
  );
  console.log(checks.join("\n"));
} finally {
  releaseSDK();
  for (const client of clients) await client.close();
  for (const context of browser.contexts())
    await context.unrouteAll({ behavior: "ignoreErrors" });
  await browser.close();
  await app?.close();
  await database.close();
}
