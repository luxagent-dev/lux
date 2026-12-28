// Failures: an unsigned, forged or stale webhook accepted; a webhook from
// another Linear workspace changing a finding; a connection without write
// syncing; Done in Linear not marking the finding fixed, or marking it twice;
// moving the issue back not undoing Linear's Mark fixed, or undoing a person's;
// a passing check not completing the issue, a still-failing check not moving
// it back, either without a comment; Linear's echo of Lux's own change marking
// the finding fixed again; a failed Jira status read breaking the dialog; the
// finding page hiding the issue state.
import { pickInFindingMenu } from "./findings-page.ts";
import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdir, writeFile } from "node:fs/promises";
import { chromium } from "playwright";
process.env.LINEAR_WEBHOOK_SECRET = "linear-webhook-test-secret";
// Lets Lux reach the offline Jira server on 127.0.0.1.
process.env.LUX_RUNTIME = "local";
process.env.LUX_ENCRYPTION_KEY ||= randomBytes(32).toString("base64");
import { findingFeatureFixture } from "./finding-feature-fixture.ts";
import { checkPage } from "./ui-audit.ts";
import {
  reviewBoxlessControlContrast,
  reviewUnmeasuredContrast,
} from "./ui-contrast.ts";
import policy from "../ui-policy.json" with { type: "json" };
import { seal } from "../src/secrets.ts";
import { settleFixRequests } from "../src/fix-request.ts";
import {
  receiveLinearWebhook,
  reportFixCheckToLinear,
  verifyLinearWebhook,
} from "../src/linear-sync.ts";

// Offline Jira: one issue whose status the test controls.
let jiraStatus: number | { name: string; key: string } = {
  name: "In Progress",
  key: "indeterminate",
};
const jira = createServer((req, res) => {
  const reply = (status: number, data: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(data));
  };
  if (req.url === "/rest/api/3/issue/FW-42?fields=status")
    return typeof jiraStatus === "number"
      ? reply(jiraStatus, {})
      : reply(200, {
          fields: {
            status: {
              name: jiraStatus.name,
              statusCategory: { key: jiraStatus.key },
            },
          },
        });
  reply(404, {});
});
await new Promise<void>((resolve) => jira.listen(0, "127.0.0.1", resolve));
const jiraOrigin = `http://127.0.0.1:${(jira.address() as { port: number }).port}`;

const app = await findingFeatureFixture(),
  browser = await chromium.launch();
const output = "test-results/linear-sync";
await mkdir(output, { recursive: true });
const checks: string[] = [];
const [first, second] = app.findings as [
  (typeof app.findings)[number],
  (typeof app.findings)[number],
];

// Offline Linear: a team workflow and two issues whose states the test sets.
const states = [
  { id: "s-todo", name: "Todo", type: "unstarted", position: 0 },
  { id: "s-progress", name: "In Progress", type: "started", position: 1 },
  { id: "s-review", name: "In Review", type: "started", position: 2 },
  { id: "s-done", name: "Done", type: "completed", position: 3 },
  { id: "s-canceled", name: "Canceled", type: "canceled", position: 4 },
];
const byName = (name: string) => states.find((s) => s.name === name)!;
const issues = new Map<string, { name: string; type: string }>();
const calls: { kind: string; variables: Record<string, string> }[] = [];
const transport = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.hostname !== "api.linear.app") return transport(input, init);
  const { query, variables = {} } = await new Request(input, init).json();
  let data;
  if (query.includes("issueUpdate")) {
    const { name, type } = states.find((s) => s.id === variables.stateId)!;
    issues.set(variables.id, { name, type });
    calls.push({ kind: "issueUpdate", variables });
    data = { issueUpdate: { success: true } };
  } else if (query.includes("commentCreate")) {
    calls.push({ kind: "commentCreate", variables });
    data = { commentCreate: { success: true } };
  } else if (query.includes("issue(id:")) {
    const state = issues.get(variables.id);
    data = {
      issue: state
        ? {
            state,
            team: { states: { nodes: states } },
          }
        : null,
    };
  } else if (query.includes("teams(")) data = { teams: { nodes: [] } };
  else throw new Error(`Unexpected mock query: ${query}`);
  return Response.json({ data });
};

const setLinear = (issueId: string, name: string) => {
  const { type } = byName(name);
  issues.set(issueId, { name, type });
};
const sign = (body: string) =>
  createHmac("sha256", process.env.LINEAR_WEBHOOK_SECRET!)
    .update(body)
    .digest("hex");
// What the webhook route does: verify the raw body, then apply it.
const deliver = async (
  issueId: string,
  overrides: Record<string, unknown> = {},
) => {
  const body = JSON.stringify({
    type: "Issue",
    action: "update",
    organizationId: "fixture-workspace",
    webhookTimestamp: Date.now(),
    data: { id: issueId },
    updatedFrom: { stateId: "previous" },
    ...overrides,
  });
  assert.ok(verifyLinearWebhook(Buffer.from(body), sign(body)));
  return receiveLinearWebhook(JSON.parse(body));
};
const request = (method: string, path: string, data?: unknown) =>
  fetch(app.origin + "/api/v1" + path, {
    method,
    headers: {
      "content-type": "application/json",
      authorization: "Bearer write",
    },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
const fixRequest = async (id: string) =>
  (await app.store.get("finding", id)).fixRequest;
const checkRun = async (findingId: string, status: string) => {
  const id = randomUUID();
  await app.pool.query(
    "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'run',$2,$3)",
    [
      app.owner,
      id,
      JSON.stringify({
        id,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        state: "completed",
        fixCheck: { findingId },
        fixResult: { status, observedAt: new Date().toISOString() },
      }),
    ],
  );
  return id;
};

const issueA = randomUUID(),
  issueB = randomUUID();
try {
  await app.pool.query(
    `INSERT INTO lux_linear_connections(owner,workspace_id,workspace_name,access_box,refresh_box,expires_at)
     VALUES($1,'fixture-workspace','Fieldwork',$2,$3,now()+interval '1 day')`,
    [
      app.owner,
      seal("offline-linear", `${app.owner}:linear:access`),
      seal("offline-refresh", `${app.owner}:linear:refresh`),
    ],
  );
  for (const [finding, issue, key] of [
    [first, issueA, "ENG-140"],
    [second, issueB, "ENG-141"],
  ] as const)
    await app.pool.query(
      `INSERT INTO lux_linear_links(owner,finding_id,issue_id,issue_identifier,issue_url,issue_state_name,issue_state_type)
       VALUES($1,$2,$3,$4,$5,'In Progress','started')`,
      [
        app.owner,
        finding.id,
        issue,
        key,
        `https://linear.app/fieldwork/issue/${key}`,
      ],
    );

  // Webhook authenticity.
  const body = Buffer.from('{"type":"Issue"}');
  assert.equal(verifyLinearWebhook(body, null), false);
  assert.equal(verifyLinearWebhook(body, "00".repeat(32)), false);
  assert.equal(verifyLinearWebhook(body, "not hex"), false);
  await assert.rejects(
    receiveLinearWebhook({
      type: "Issue",
      action: "update",
      webhookTimestamp: Date.now() - 120_000,
      data: { id: issueA },
    }),
    /too old/,
  );
  setLinear(issueA, "Done");
  assert.equal(
    await deliver(issueA, { organizationId: "another-workspace" }),
    0,
    "Another Linear workspace cannot touch this finding.",
  );
  assert.equal(await fixRequest(first.id), undefined);

  // A connection made before sync shows the state but does not sync it.
  assert.equal(await deliver(issueA), 1);
  assert.equal(await fixRequest(first.id), undefined);
  const before = await (
    await request("GET", `/findings/${first.id}/linear/context`)
  ).json();
  assert.equal(before.syncsStatus, false);
  assert.equal(before.link.state.name, "Done");
  checks.push(
    "Webhook: missing, forged and non-hex signatures rejected; deliveries older than a minute rejected; other workspaces ignored; a connection without write shows the state without syncing.",
  );

  // Linear to Lux.
  await app.pool.query(
    "UPDATE lux_linear_connections SET scope='read write' WHERE owner=$1",
    [app.owner],
  );
  await app.pool.query(
    "UPDATE lux_linear_links SET issue_state_name='In Progress',issue_state_type='started' WHERE owner=$1",
    [app.owner],
  );
  await deliver(issueA);
  const fromLinear = await fixRequest(first.id);
  assert.equal(fromLinear?.requestedBy, "linear");
  await deliver(issueA);
  assert.deepEqual(await fixRequest(first.id), fromLinear);
  setLinear(issueA, "In Review");
  await deliver(issueA);
  assert.equal(
    await fixRequest(first.id),
    undefined,
    "Leaving Done undoes Linear's Mark fixed.",
  );
  setLinear(issueB, "Done");
  assert.equal(
    (await request("POST", `/findings/${second.id}/fix-request`, {})).status,
    200,
  );
  await deliver(issueB);
  setLinear(issueB, "In Progress");
  await deliver(issueB);
  assert.equal(
    (await fixRequest(second.id))?.requestedBy,
    app.reader,
    "Linear never undoes a person's Mark fixed.",
  );
  checks.push(
    "Linear to Lux: Done marks the finding fixed once; leaving Done undoes only Linear's own request.",
  );

  // Lux to Linear.
  setLinear(issueA, "Done");
  await deliver(issueA);
  setLinear(issueA, "In Review");
  await app.pool.query(
    "UPDATE lux_linear_links SET issue_state_name='In Review',issue_state_type='started' WHERE owner=$1 AND issue_id=$2",
    [app.owner, issueA],
  );
  // The team closed issue B by hand; Lux's check will disagree.
  setLinear(issueB, "Done");
  await app.pool.query(
    "UPDATE lux_linear_links SET issue_state_name='Done',issue_state_type='completed' WHERE owner=$1 AND issue_id=$2",
    [app.owner, issueB],
  );
  const passRun = await checkRun(first.id, "fixed");
  const failRun = await checkRun(second.id, "still_failing");
  await settleFixRequests(20, reportFixCheckToLinear);
  assert.equal((await app.store.get("finding", first.id)).queueState, "fixed");
  const summary = (items: unknown[][]) =>
    items.map((item) => JSON.stringify(item)).sort();
  assert.deepEqual(
    summary(
      calls.map((c) => [
        c.kind,
        c.variables.id || c.variables.issueId,
        c.variables.stateId ?? null,
      ]),
    ),
    summary([
      ["issueUpdate", issueA, "s-done"],
      ["commentCreate", issueA, null],
      ["issueUpdate", issueB, "s-progress"],
      ["commentCreate", issueB, null],
    ]),
  );
  const comments = calls.filter((c) => c.kind === "commentCreate");
  const runLink = async (id: string) => {
    const { slug, number } = (
      await app.pool.query(
        "SELECT lux_workspace_slug(owner) AS slug,number FROM lux_page_numbers WHERE owner=$1 AND kind='run' AND id=$2",
        [app.owner, id],
      )
    ).rows[0];
    return `${app.origin}/${slug}/run/${number}`;
  };
  const passed = await runLink(passRun);
  const failed = await runLink(failRun);
  assert.ok(
    comments.some(
      (c) =>
        c.variables.issueId === issueA &&
        c.variables.body!.includes("the bug is gone") &&
        c.variables.body!.includes(passed),
    ),
  );
  assert.ok(
    comments.some(
      (c) =>
        c.variables.issueId === issueB &&
        c.variables.body!.includes("still there") &&
        c.variables.body!.includes(failed),
    ),
  );
  // Linear echoes both changes back. Neither may start a new request.
  const settledA = await fixRequest(first.id),
    settledB = await fixRequest(second.id);
  await deliver(issueA);
  await deliver(issueB);
  assert.deepEqual(await fixRequest(first.id), settledA);
  assert.deepEqual(await fixRequest(second.id), settledB);
  assert.equal(calls.length, 4);
  checks.push(
    "Lux to Linear: a passing check completes the issue and comments with the check; a still-failing check moves a done issue back to started and comments; Linear's echo changes nothing.",
  );

  // Jira: status read when the finding opens; a failed read shows none.
  await app.pool.query(
    `INSERT INTO lux_jira_connections(owner,site_url,email,token_box,project_key,project_name,issue_type_id)
     VALUES($1,$2,'qa@fieldwork.example',$3,'FW','Fieldwork','10004')`,
    [app.owner, jiraOrigin, seal("jira-test-token", `${app.owner}:jira:token`)],
  );
  await app.pool.query(
    "INSERT INTO lux_jira_links(owner,finding_id,issue_key,issue_url) VALUES($1,$2,'FW-42',$3)",
    [app.owner, second.id, `${jiraOrigin}/browse/FW-42`],
  );
  jiraStatus = 500;
  const failedJira = await request("GET", `/findings/${second.id}/jira`);
  assert.equal(failedJira.status, 200);
  assert.equal((await failedJira.json()).issue.status, null);
  jiraStatus = { name: "In Progress", key: "indeterminate" };
  assert.equal(
    (await (await request("GET", `/findings/${second.id}/jira`)).json()).issue
      .status.name,
    "In Progress",
  );
  checks.push("Jira: status read on open; a failed read returns no status.");

  for (const width of [1440, 390])
    for (const theme of ["dark", "light"] as const) {
      const page = await browser.newPage({
        viewport: { width, height: 960 },
        colorScheme: theme,
        reducedMotion: "reduce",
        hasTouch: width === 390,
      });
      await page.addInitScript(
        (mode) =>
          window.addEventListener("DOMContentLoaded", () => {
            document.documentElement.dataset.mode = mode;
            document.documentElement.style.colorScheme = mode;
          }),
        theme,
      );
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message));
      const audit = async (state: string) => {
        const report = await checkPage(page, policy);
        const controls = await reviewBoxlessControlContrast(
            page,
            report.findings,
          ),
          measured = new Set(controls.map((p) => p.selector));
        const contrastProof = [
          ...controls,
          ...(await reviewUnmeasuredContrast(
            page,
            report.findings.filter((f) => !measured.has(f.selector)),
          )),
        ];
        for (const item of contrastProof) measured.add(item.selector);
        await writeFile(
          `${output}/${width}-${theme}-${state}.json`,
          JSON.stringify({ ...report, contrastProof }, null, 2),
        );
        assert.deepEqual(
          report.findings.filter((f) => !measured.has(f.selector)),
          [],
          state,
        );
        await page.screenshot({
          path: `${output}/${width}-${theme}-${state}.png`,
          fullPage: true,
        });
      };
      await page.goto(app.origin + `/#finding/${second.id}`);
      await page
        .getByRole("link", { name: "Open ENG-141", exact: true })
        .waitFor();
      await page
        .locator(".linear-issue-state", { hasText: "In Progress" })
        .waitFor();
      // At its end, where the bar with the actions covers nothing.
      await page.evaluate(() =>
        window.scrollTo({ top: document.body.scrollHeight }),
      );
      await audit("finding");
      await pickInFindingMenu(page, "Jira issue");
      const dialog = page.getByRole("dialog");
      await dialog.getByText("Jira shows it as In Progress.").waitFor();
      await dialog.getByText(/Status sync is not available in Jira/).waitFor();
      await audit("jira");
      await page.keyboard.press("Escape");
      await page.goto(app.origin + `/#finding/${first.id}`);
      await pickInFindingMenu(page, "Jira issue");
      const createIssue = page.getByRole("button", {
        name: "Create Jira issue",
        exact: true,
      });
      await createIssue.waitFor();
      await page.route(
        "**/api/findings/*/jira",
        (route) =>
          route.fulfill({
            status: 503,
            json: { error: "Temporarily unavailable." },
          }),
        { times: 1 },
      );
      await createIssue.focus();
      await page.keyboard.press("Enter");
      await page.getByRole("dialog").getByRole("alert").waitFor();
      assert(
        await createIssue.evaluate(
          (button) => button === document.activeElement,
        ),
      );
      assert.deepEqual(errors, []);
      checks.push(
        `${width}px ${theme}: Linear issue state beside the issue link; Jira dialog with status and the Jira limit.`,
      );
      await page.close();
    }
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify(
      {
        passed: true,
        command:
          "LUX_TEST_DATABASE_URL=… node scripts/test-suite.mjs browser test/linear-sync-browser.ts",
        source:
          "Signed webhook bodies -> production verification and handlers -> PostgreSQL. Linear GraphQL and Jira REST are offline fakes; no real provider requests.",
        checks,
      },
      null,
      2,
    ),
  );
} finally {
  globalThis.fetch = transport;
  await browser.close();
  await app.close();
  jira.close();
}
