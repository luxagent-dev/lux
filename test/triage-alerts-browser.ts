// Ways these features can fail, written before the implementation:
// Notes: a read-only or foreign token edits a note; other queue changes drop it;
//   clearing leaves stale text; oversized notes are stored; edits leave no
//   activity; the finding page, inbox card or issue drafts omit it.
// Not a bug: closing as invalid never reaches agents' known findings; a manual
//   duplicate close is treated as intended behavior; reopening keeps a stale
//   decision; a reason is optional.
// CSV export: spreadsheet formulas run (= + - @ tab CR prefixes); quotes,
//   commas or newlines split rows; filters are ignored and snoozed or closed
//   findings leak; another account's findings appear; a token without read
//   scope exports; exports are unbounded.
// Email alerts: the caller chooses an arbitrary recipient; email is offered
//   when the instance cannot send it; an account without a verified email
//   saves a destination; provider failures look delivered; daily volume is
//   unbounded; the provider key leaks into status.
// Jira: a non-Atlassian or plain-HTTP site is accepted (request forgery); the
//   API token leaks back to the browser; retries create duplicate issues;
//   rejected findings are sent; disconnecting keeps the token.
import {
  openFindingsMenu,
  pickInFindingMenu,
  pickInFindingsMenu,
} from "./findings-page.ts";
import { openSetting } from "./settings-page.ts";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { chromium, type Page } from "playwright";
import { findingFeatureFixture } from "./finding-feature-fixture.ts";
import { checkPage } from "./ui-audit.ts";
import {
  reviewBoxlessControlContrast,
  reviewUnmeasuredContrast,
} from "./ui-contrast.ts";
import {
  queueReportedFinding,
  deliverPendingWebhooks,
} from "../src/outgoing-webhook.ts";
import { openPage } from "../src/open-page.ts";
import { pageAddress } from "../src/page-address.ts";
import { readKnownFindings } from "../src/finding-history.ts";
import policy from "../ui-policy.json" with { type: "json" };

process.env.LUX_RUNTIME = "local";
process.env.LUX_ENCRYPTION_KEY = randomBytes(32).toString("base64");
type Captured = { path: string; auth: string; body: Record<string, unknown> };
const emails: Captured[] = [],
  jira: Captured[] = [];
let emailStatus = 200;
const provider = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString();
  const body = text ? JSON.parse(text) : {};
  const auth = String(req.headers.authorization || "");
  const reply = (status: number, data: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(data));
  };
  if (req.url === "/emails" && req.method === "POST") {
    emails.push({ path: req.url, auth, body });
    return reply(emailStatus, { id: randomUUID() });
  }
  if (req.url?.startsWith("/rest/api/3/")) {
    jira.push({ path: `${req.method} ${req.url}`, auth, body });
    const expected = `Basic ${Buffer.from("qa@fieldwork.example:jira-test-token").toString("base64")}`;
    if (auth !== expected)
      return reply(401, { errorMessages: ["Unauthorized"] });
    if (req.url === "/rest/api/3/project/FW" && req.method === "GET")
      return reply(200, {
        id: "10000",
        key: "FW",
        name: "Fieldwork",
        issueTypes: [
          { id: "10001", name: "Task", subtask: false },
          { id: "10004", name: "Bug", subtask: false },
        ],
      });
    if (req.url === "/rest/api/3/issue" && req.method === "POST")
      return reply(201, {
        id: "10100",
        key: `FW-${jira.filter((r) => r.path === "POST /rest/api/3/issue").length + 41}`,
        self: "ignored",
      });
    return reply(404, { errorMessages: ["Not found"] });
  }
  reply(404, {});
});
await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
const providerOrigin = `http://127.0.0.1:${(provider.address() as { port: number }).port}`;
process.env.EMAIL_API_URL = providerOrigin;
process.env.RESEND_API_KEY = "email-test-key";
process.env.LUX_EMAIL_FROM = "Lux <alerts@lux.test>";

const app = await findingFeatureFixture(),
  browser = await chromium.launch();
const output = "test-results/triage-alerts";
await rm(output, { recursive: true, force: true });
await mkdir(output, { recursive: true });
const checks: string[] = [];
const [finding, second] = app.findings as [
  (typeof app.findings)[0],
  (typeof app.findings)[0],
];
const request = (
  method: string,
  path: string,
  data?: unknown,
  token = "write",
) =>
  fetch(app.origin + "/api/v1" + path, {
    method,
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
const queue = (id: string, data: unknown, token = "write") =>
  request("PUT", `/findings/${id}/queue`, data, token);
const count = async (sql: string) =>
  (await app.pool.query(sql, [app.owner])).rows[0].n as number;

try {
  // Notes through the agent API.
  assert.equal((await queue(finding.id, { note: "x" }, "read")).status, 403);
  assert.equal((await queue(finding.id, { note: "x" }, "other")).status, 404);
  assert.equal(
    (await queue(finding.id, { note: "x".repeat(4001) })).status,
    400,
  );
  assert.equal(
    (await queue(finding.id, { note: "Known since the 3.2 release." })).status,
    200,
  );
  await queue(finding.id, { priority: "high" });
  assert.equal(
    (await app.store.get("finding", finding.id)).note,
    "Known since the 3.2 release.",
  );
  await queue(finding.id, { note: "  " });
  assert.equal((await app.store.get("finding", finding.id)).note, undefined);
  await queue(finding.id, {
    note: "Only on saved addresses outside the US. Fix planned with the address form rewrite.",
  });
  const activity = await (
    await request("GET", `/findings/${finding.id}/activity`)
  ).json();
  assert.equal(
    activity.filter((event: { kind: string }) => event.kind === "note").length,
    3,
  );
  const issue = await (
    await request("GET", `/findings/${finding.id}/github-issue`)
  ).json();
  assert.match(issue.body, /### Team note\n\nOnly on saved addresses/);
  checks.push(
    "Notes: scopes, foreign account, size limit, survives other changes, clears, activity, GitHub draft.",
  );

  // Not a bug.
  assert.equal(
    (await queue(second.id, { state: "invalid" })).status,
    400,
    "a reason is required",
  );
  await queue(second.id, {
    state: "duplicate",
    reason: "Same as the discount bug.",
  });
  assert.equal(
    (await app.store.get("finding", second.id)).notABugReason,
    undefined,
  );
  await queue(second.id, { state: "triage", reason: "Different cause." });
  await queue(second.id, {
    state: "invalid",
    reason: "Saved addresses are cleared on purpose after 90 days.",
  });
  const known = await readKnownFindings(app.store, finding.runId, {});
  const decision = known.findings.find((item) => item.id === second.id);
  assert.equal(
    decision?.notABug,
    "Saved addresses are cleared on purpose after 90 days.",
  );
  assert.equal(
    known.findings.find((item) => item.id === finding.id)?.notABug,
    undefined,
  );
  await queue(second.id, { state: "triage", reason: "Retest" });
  assert.equal(
    (await app.store.get("finding", second.id)).notABugReason,
    undefined,
  );
  await queue(second.id, {
    state: "invalid",
    reason: "Saved addresses are cleared on purpose after 90 days.",
  });
  checks.push(
    "Not a bug: reason required, duplicate close excluded, agents see the reason in known findings, reopen clears it.",
  );

  // CSV export.
  await queue(finding.id, {
    note: '=HYPERLINK("https://evil.example","Click")\n+1, "quoted"',
  });
  assert.equal(
    (await request("POST", "/findings/export", {}, "other")).status,
    200,
  );
  assert.equal(
    (await (await request("POST", "/findings/export", {}, "other")).text())
      .trim()
      .split("\n").length,
    1,
    "another account exports only its header",
  );
  const exported = await request("POST", "/findings/export", {});
  assert.equal(exported.status, 200);
  assert.match(exported.headers.get("content-type") || "", /^text\/csv/);
  assert.match(
    exported.headers.get("content-disposition") || "",
    /attachment; filename="lux-findings-\d{4}-\d{2}-\d{2}\.csv"/,
  );
  const csv = await exported.text();
  assert.equal(
    csv.split("\r\n")[0],
    "Finding ID,Title,Project,Severity,Status,State,Priority,Assignee,Tags,Surface,Expected,Actual,Steps,Impact,Suggested fix,Note,Not a bug,Observations,Created,Link",
  );
  assert(csv.includes(finding.id));
  assert(!csv.includes(second.id), "closed findings stay out by default");
  assert(
    csv.includes(
      `"'=HYPERLINK(""https://evil.example"",""Click"")\n+1, ""quoted"""`,
    ),
    "formula neutralized and quotes escaped",
  );
  const all = await (
    await request("POST", "/findings/export", {
      includeClosed: true,
      snooze: "all",
    })
  ).text();
  assert(all.includes(second.id));
  assert(all.includes("Saved addresses are cleared on purpose"));
  await queue(finding.id, {
    note: "Only on saved addresses outside the US. Fix planned with the address form rewrite.",
  });
  checks.push(
    "CSV: content type and filename, filters, closed findings, account isolation, formula neutralization, quote and newline escaping.",
  );

  // Email alerts: recipient is the verified account email only.
  assert.equal(
    (
      await request("PUT", "/account/webhook", {
        kind: "email",
        address: "someone@else.example",
      })
    ).status,
    400,
  );
  const unavailable = process.env.RESEND_API_KEY;
  delete process.env.RESEND_API_KEY;
  assert.deepEqual(
    await (await request("GET", "/account/webhook/email")).json(),
    { available: false },
  );
  assert.equal(
    (await request("PUT", "/account/webhook", { kind: "email" })).status,
    503,
  );
  process.env.RESEND_API_KEY = unavailable;
  assert.deepEqual(
    await (
      await request("GET", "/account/webhook/email", undefined, "other")
    ).json(),
    { available: true },
    "no verified email means no address",
  );
  assert.equal(
    (await request("PUT", "/account/webhook", { kind: "email" }, "other"))
      .status,
    403,
  );
  // Jira validation before the browser journey.
  for (const siteUrl of [
    "http://fieldwork.atlassian.net",
    "https://evil.example",
    "https://fieldwork.atlassian.net.evil.example",
  ])
    assert.equal(
      (
        await request("PUT", "/integrations/jira", {
          siteUrl,
          email: "qa@fieldwork.example",
          apiToken: "jira-test-token",
          projectKey: "FW",
        })
      ).status,
      400,
      siteUrl,
    );
  assert.equal(
    (
      await request("PUT", "/integrations/jira", {
        siteUrl: providerOrigin,
        email: "qa@fieldwork.example",
        apiToken: "wrong-token",
        projectKey: "FW",
      })
    ).status,
    400,
  );
  assert.equal(
    (await request("POST", `/findings/${finding.id}/jira`, {})).status,
    409,
    "connect first",
  );
  checks.push(
    "Email: no caller-chosen recipient, unavailable instance, unverified account. Jira: site validation and bad credentials.",
  );

  // The browser journey, recorded once for review.
  const journey = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    colorScheme: "dark",
    recordVideo: { dir: `${output}/video`, size: { width: 1440, height: 900 } },
  });
  const page = await journey.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const pause = (ms = 900) => page.waitForTimeout(ms);
  const shot = (name: string) =>
    page.screenshot({ path: `${output}/journey-${name}.png` });
  await page.goto(app.origin + `/#finding/${finding.id}`);
  await page.getByText("Only on saved addresses outside the US.").waitFor();
  await pause();
  // Edit the note.
  await page.getByRole("button", { name: "Edit note", exact: true }).click();
  const noteField = page.getByLabel("Note", { exact: true });
  await noteField.fill(
    "Only on saved addresses outside the US. Fix planned with the address form rewrite, owned by checkout.",
  );
  await pause(500);
  await shot("1-note-dialog");
  await page.getByRole("button", { name: "Save note", exact: true }).click();
  await page.getByText("owned by checkout.").waitFor();
  await pause();
  await shot("2-note-saved");
  // Mark the second finding as not a bug from its page.
  await queue(second.id, { state: "triage", reason: "Demo" });
  await page.goto(app.origin + `/#finding/${second.id}`);
  await pickInFindingMenu(page, "Not a bug");
  await page
    .getByLabel("Why is this expected?", { exact: true })
    .fill("Saved addresses are cleared on purpose after 90 days.");
  await pause(500);
  await shot("3-not-a-bug-dialog");
  await page
    .getByRole("button", { name: "Mark not a bug", exact: true })
    .click();
  await page
    .getByText(
      "Not a bug: Saved addresses are cleared on purpose after 90 days.",
    )
    .waitFor();
  await pause();
  await shot("4-not-a-bug-saved");
  // Inbox with the note and CSV export.
  await page.goto(app.origin + "/#findings");
  await page.locator(`[data-finding-id="${finding.id}"]`).waitFor();
  await pause();
  await shot("5-inbox-note");
  const downloadPromise = page.waitForEvent("download");
  await pickInFindingsMenu(page, "Export CSV");
  const download = await downloadPromise;
  assert.match(download.suggestedFilename(), /^lux-findings-.*\.csv$/);
  const downloaded = await readFile(await download.path(), "utf8");
  assert(downloaded.includes(finding.id));
  await writeFile(`${output}/exported-findings.csv`, downloaded);
  await pause();
  // Connections: email and Jira.
  await openSetting(page, "Connections");
  const connections = page.getByRole("dialog", {
    name: "Connections",
    exact: true,
  });
  await connections.getByRole("button", { name: /^Email/ }).click();
  await connections.getByText("reader@fieldwork.example").waitFor();
  await pause();
  await connections
    .getByRole("button", { name: "Turn on email alerts", exact: true })
    .click();
  await connections.getByText("Sending new bugs to").waitFor();
  await connections
    .getByRole("button", { name: "Send test email", exact: true })
    .click();
  await page.getByText("Test email sent.").waitFor();
  assert.equal(emails.length, 1);
  assert.deepEqual(emails[0]!.body.to, ["reader@fieldwork.example"]);
  assert.equal(emails[0]!.auth, "Bearer email-test-key");
  await pause();
  await connections.getByRole("button", { name: /^Jira/ }).click();
  await connections
    .getByRole("button", { name: "Connect Jira", exact: true })
    .click();
  await connections
    .getByLabel("Jira site", { exact: true })
    .fill(providerOrigin);
  await connections
    .getByLabel("Atlassian email", { exact: true })
    .fill("qa@fieldwork.example");
  await connections
    .getByLabel("API token", { exact: true })
    .fill("jira-test-token");
  await connections.getByLabel("Project key", { exact: true }).fill("FW");
  await pause(500);
  await shot("6-connect-jira");
  await connections
    .getByRole("button", { name: "Save Jira", exact: true })
    .click();
  await connections
    .locator(".connections-pane")
    .getByText("Fieldwork (FW)")
    .waitFor();
  await pause();
  await shot("7-connections");
  const status = await (await request("GET", "/integrations/jira")).text();
  assert(!status.includes("jira-test-token"), "token never returns");
  await page.keyboard.press("Escape");
  // Create a Jira issue from the finding.
  await page.goto(app.origin + `/#finding/${finding.id}`);
  await pickInFindingMenu(page, "Jira issue");
  await page.getByRole("dialog").getByText("Fieldwork (FW)").waitFor();
  await pause(500);
  await shot("8-jira-dialog");
  await page
    .getByRole("button", { name: "Create Jira issue", exact: true })
    .click();
  await page.getByRole("link", { name: "Open FW-42", exact: true }).waitFor();
  await pause(1200);
  await shot("9-jira-created");
  const created = jira.filter((r) => r.path === "POST /rest/api/3/issue");
  assert.equal(created.length, 1);
  const fields = created[0]!.body.fields as Record<string, unknown>;
  assert.deepEqual(fields.project, { key: "FW" });
  assert.deepEqual(fields.issuetype, { id: "10004" });
  assert.equal(fields.summary, finding.title);
  assert.match(JSON.stringify(fields.description), /owned by checkout/);
  await page.keyboard.press("Escape");
  await pause(500);
  await journey.close();
  assert.deepEqual(errors, []);
  const video = await page.video()!.path();
  execFileSync("ffmpeg", [
    "-y",
    "-loglevel",
    "error",
    "-i",
    video,
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-movflags",
    "+faststart",
    `${output}/journey.mp4`,
  ]);
  checks.push(
    "Browser journey: edit note, not a bug, inbox note, CSV download, email on and test, Jira connect, Jira issue.",
  );

  // Jira retries reuse the issue; rejected findings stay out.
  const again = await (
    await request("POST", `/findings/${finding.id}/jira`, {})
  ).json();
  assert.equal(again.key, "FW-42");
  assert.equal(
    jira.filter((r) => r.path === "POST /rest/api/3/issue").length,
    1,
  );
  await app.pool.query(
    "UPDATE lux_records SET data=jsonb_set(data,'{status}','\"rejected\"') WHERE owner=$1 AND id=$2",
    [app.owner, second.id],
  );
  assert.equal(
    (await request("POST", `/findings/${second.id}/jira`, {})).status,
    409,
  );
  await app.pool.query(
    "UPDATE lux_records SET data=jsonb_set(data,'{status}','\"suspected\"') WHERE owner=$1 AND id=$2",
    [app.owner, second.id],
  );
  // A workspace member files a suspected finding into the owner's project and sees no token.
  assert.equal(
    (await request("GET", `/findings/${finding.id}/jira`, undefined, "other"))
      .status,
    404,
  );
  await app.pool.query(
    "INSERT INTO lux_finding_team_members(owner,user_id,email,role) VALUES($1,'user_other','member@example.test','member')",
    [app.owner],
  );
  const memberView = await (
    await request("GET", `/findings/${finding.id}/jira`, undefined, "other")
  ).json();
  assert.deepEqual(memberView, {
    issue: {
      key: "FW-42",
      url: `${providerOrigin}/browse/FW-42`,
      status: null,
    },
    project: { key: "FW", name: "Fieldwork" },
  });
  const memberIssue = await (
    await request("POST", `/findings/${second.id}/jira`, {}, "other")
  ).json();
  assert.equal(memberIssue.key, "FW-43");
  await app.pool.query(
    "DELETE FROM lux_finding_team_members WHERE owner=$1 AND user_id='user_other'",
    [app.owner],
  );

  // Email deliveries go through the shared alert queue with a daily cap.
  process.env.DATABASE_URL = app.databaseUrl;
  await queueReportedFinding(
    app.store,
    await app.store.get("finding", finding.id),
  );
  assert.equal(await deliverPendingWebhooks(5, Date.now() + 10000), 1);
  const alert = emails.at(-1)!;
  assert.equal(alert.body.subject, `Bug found: ${finding.title}`);
  const link = String(alert.body.text).match(/^Open in Lux: (\S+)$/m)?.[1];
  assert.ok(link);
  const { slug, code } = (
    await app.pool.query(
      "SELECT lux_workspace_slug(owner) AS slug, data->>'code' AS code FROM lux_records WHERE owner=$1 AND kind='finding' AND id=$2",
      [app.owner, finding.id],
    )
  ).rows[0];
  assert.equal(link, `${app.origin}/${slug}/finding/${code}`);
  const opened = await openPage(
    { owner: app.owner, personId: app.reader },
    pageAddress(new URL(link).pathname)!,
  );
  assert.equal(opened?.address, "#finding/" + finding.id);
  assert(!JSON.stringify(alert.body).includes("email-test-key"));
  emailStatus = 500;
  await app.pool.query("DELETE FROM lux_webhook_deliveries WHERE owner=$1", [
    app.owner,
  ]);
  await queueReportedFinding(
    app.store,
    await app.store.get("finding", finding.id),
  );
  assert.equal(await deliverPendingWebhooks(5, Date.now() + 10000), 0);
  const webhooks = await (await request("GET", "/account/webhooks")).json();
  const emailStatusRow = webhooks.find(
    (row: { kind: string }) => row.kind === "email",
  );
  assert.equal(emailStatusRow.lastDeliveryStatus, "retrying");
  assert(!JSON.stringify(webhooks).includes("email-test-key"));
  emailStatus = 200;
  await app.pool.query(
    `INSERT INTO lux_webhook_deliveries(id,owner,webhook_id,finding_id,status,delivered_at)
     SELECT gen_random_uuid(),$1,id,gen_random_uuid(),'delivered',now()
     FROM lux_webhooks, generate_series(1,50) WHERE owner=$1 AND kind='email'`,
    [app.owner],
  );
  await app.pool.query(
    "UPDATE lux_webhook_deliveries SET next_attempt_at=now() WHERE owner=$1 AND status='pending'",
    [app.owner],
  );
  const before = emails.length;
  assert.equal(await deliverPendingWebhooks(5, Date.now() + 10000), 0);
  assert.equal(emails.length, before, "daily cap stops sending");
  assert.equal(
    await count(
      "SELECT count(*)::int AS n FROM lux_webhook_deliveries WHERE owner=$1 AND status='failed' AND last_error LIKE 'Daily email limit%'",
    ),
    1,
  );
  checks.push(
    "Jira retry reuse, rejected finding excluded, member access through the owner's connection. Email: queued alert, subject and link, retry status, no key leak, daily cap.",
  );

  // Visual policy at both widths and themes for the changed states.
  for (const width of [1440, 390])
    for (const theme of ["dark", "light"] as const) {
      const view = await browser.newPage({
        viewport: { width, height: 960 },
        colorScheme: theme,
        reducedMotion: "reduce",
        hasTouch: width === 390,
      });
      await view.addInitScript(
        (mode) =>
          window.addEventListener("DOMContentLoaded", () => {
            document.documentElement.dataset.mode = mode;
            document.documentElement.style.colorScheme = mode;
          }),
        theme,
      );
      const audit = async (state: string) => {
        const report = await checkPage(view, policy);
        const controls = await reviewBoxlessControlContrast(
            view,
            report.findings,
          ),
          measured = new Set(controls.map((p) => p.selector));
        const contrastProof = [
          ...controls,
          ...(await reviewUnmeasuredContrast(
            view,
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
          `${width} ${theme} ${state}`,
        );
        await view.screenshot({
          path: `${output}/${width}-${theme}-${state}.png`,
          fullPage: true,
        });
      };
      await view.goto(app.origin + `/#finding/${finding.id}`);
      await view.getByText("owned by checkout.").waitFor();
      await audit("finding-note");
      await view.goto(app.origin + `/#finding/${second.id}`);
      await view.getByText(/^Not a bug: /).waitFor();
      await audit("not-a-bug");
      await view.goto(app.origin + "/#findings");
      await view.locator(`[data-finding-id="${finding.id}"]`).waitFor();
      const menu = await openFindingsMenu(view);
      await menu
        .getByRole("menuitem", { name: "Export CSV", exact: true })
        .waitFor();
      await view.keyboard.press("Escape");
      await menu.waitFor({ state: "hidden" });
      await audit("inbox");
      await openConnections(view);
      await view
        .getByRole("dialog", { name: "Connections" })
        .getByRole("button", { name: /^Jira/ })
        .click();
      await view
        .locator(".connections-pane")
        .getByText("Fieldwork (FW)")
        .waitFor();
      await audit("connections");
      await view.close();
      checks.push(
        `${width}px ${theme}: UI policy on note, not a bug, inbox, connections.`,
      );
    }

  await request("DELETE", "/integrations/jira");
  assert.equal(
    await count(
      "SELECT count(*)::int AS n FROM lux_jira_connections WHERE owner=$1",
    ),
    0,
  );
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify(
      {
        passed: true,
        command:
          "LC_ALL=en_US.UTF-8 TMPDIR=/tmp node --import ./test/offline-openai.ts test/triage-alerts-browser.ts",
        source:
          "Browser and REST -> production handlers -> PostgreSQL. Synthetic findings. Email and Jira use a local fake provider; nothing leaves the machine.",
        checks,
      },
      null,
      2,
    ),
  );
} finally {
  await browser.close();
  await app.close();
  provider.close();
}

async function openConnections(view: Page) {
  await openSetting(view, "Connections");
  await view
    .getByRole("dialog", { name: "Connections", exact: true })
    .waitFor();
}
