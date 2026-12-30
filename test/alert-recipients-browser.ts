// Failure cases, written before the code:
// - Someone gets alerts without agreeing, or because a mail scanner opened
//   their link. The API reveals a link, so an owner confirms for someone else.
// - An expired, replaced or removed link still works.
// - A suspected bug, run failure, cost alert or test message reaches an outside
//   person, or the email carries the private Lux link or the steps.
// - One person sees another's address, or one refused address makes everyone
//   else get the same alert twice.
// - Unsubscribing fails from the email app or the page, leaves queued alerts,
//   or the owner can add that person (or their alias) back.
// - Lux emails one address, or strangers, without limit, including after a
//   failed email, after removing people, or from several workspaces.
// - More than 10 people, or the 50-a-day limit skips outside people.
// - Removing one destination, or all, deletes outside people by accident;
//   outside people appear in the destination list older clients read.
// - An agent adds an outside address without the owner's approval.
// - A company member who is not an admin reads or changes the list. The list of
//   one workspace appears in another.
// - Account deletion keeps addresses.
// - Someone limited to one project gets another project's bugs, or gets every
//   project's after theirs is deleted. Resending a link widens the choice. An
//   agent's approval hides which projects it covers.
// - The screens break at phone or desktop width, or in light or dark.
// Uses the production Next server and PostgreSQL. Clerk and the email provider
// are local fixtures; nothing leaves the machine.
import { releaseCases } from "../scripts/test-cases.mjs";
import { openSettingsMenu } from "./settings-page.ts";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { chromium, type Page } from "playwright";
import { clerkBuildFixture } from "./clerk-build-fixture.ts";
import { createHostedHTTPFixture } from "./hosted-http-fixture.ts";
import { performanceDatabase } from "./performance-database.ts";
import { checkAccountPage } from "./account-page-audit.ts";
import { checkPage } from "./ui-audit.ts";
import { reviewUnmeasuredContrast } from "./ui-contrast.ts";
import { agentSchema, projectSchema, type Finding } from "../src/domain.ts";
import { PostgresStore, database as appDatabase } from "../src/postgres.ts";
import { digest } from "../src/secrets.ts";
import {
  deliverPendingWebhooks,
  queueCostAlert,
  queueReportedFinding,
} from "../src/outgoing-webhook.ts";

const output = "test-results/alert-recipients";
await rm(output, { recursive: true, force: true });
await mkdir(output, { recursive: true });
const checks: string[] = [];
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));

type Email = {
  to: string[];
  subject: string;
  text: string;
  headers?: Record<string, string>;
};
const emails: { key?: string; message: Email }[] = [];
const refused = new Set<string>();
const provider = createServer((request, response) => {
  let body = "";
  request.on("data", (chunk) => (body += chunk));
  request.on("end", () => {
    const message = JSON.parse(body) as Email;
    const refuse = refused.has(message.to[0]!);
    if (!refuse)
      emails.push({
        key: request.headers["idempotency-key"] as string | undefined,
        message,
      });
    response
      .writeHead(refuse ? 500 : 200, { "content-type": "application/json" })
      .end("{}");
  });
});
await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
const mail = {
  LUX_RUNTIME: "local",
  EMAIL_API_URL: `http://127.0.0.1:${(provider.address() as { port: number }).port}`,
  RESEND_API_KEY: "email-test-key",
  LUX_EMAIL_FROM: "Lux <alerts@lux.test>",
};
Object.assign(process.env, mail);

const database = await performanceDatabase();
process.env.LUX_TEST_DATABASE_URL = database.url;
const browser = await chromium.launch();
let app: Awaited<ReturnType<typeof createHostedHTTPFixture>> | undefined;
try {
  app = await createHostedHTTPFixture((url) => {
    process.env.DATABASE_URL = url;
    return mail;
  });
  const { origin, pool } = app;
  const person = () => {
    const uuid = randomUUID();
    const id = `user_token_email_${uuid}`;
    return { id, owner: `clerk:${id}`, email: `${uuid}@example.test` };
  };
  const address = (name: string) =>
    `${name}-${randomUUID().slice(0, 8)}@example.test`;
  type Person = ReturnType<typeof person>;
  const cookies = (who: Person, workspace?: string) =>
    app!.headers(who.id).cookie +
    (workspace ? `; lux_workspace=${workspace}` : "");
  const call = async (
    who: Person,
    path: string,
    method = "GET",
    body?: unknown,
    workspace?: string,
  ) => {
    const headers = { origin, cookie: cookies(who, workspace) };
    const csrf =
      method === "GET"
        ? ""
        : (await (await fetch(`${origin}/api/state`, { headers })).json()).csrf;
    const response = await fetch(`${origin}/api${path}`, {
      method,
      headers: {
        ...headers,
        "content-type": "application/json",
        "x-lux-csrf": csrf,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    assert(!text.includes("email-test-key"));
    return { status: response.status, data: JSON.parse(text) };
  };
  const list = async (who: Person, workspace?: string) =>
    (
      await call(
        who,
        "/account/webhook/recipients",
        "GET",
        undefined,
        workspace,
      )
    ).data.recipients as { id: string; email: string; state: string }[];
  const add = (who: Person, email: string, workspace?: string) =>
    call(who, "/account/webhook/recipients", "POST", { email }, workspace);
  const sentTo = (email: string) =>
    emails.filter(({ message }) => message.to[0] === email);
  const linkFor = (email: string) =>
    sentTo(email)
      .at(-1)!
      .message.text.match(/https?:\/\/\S+\/alert-emails\?token=\S+/)![0];
  const act = (link: string, action?: string) =>
    fetch(
      link.replace("/alert-emails", "/api/alert-emails") +
        (action ? `&action=${action}` : ""),
      { method: "POST", redirect: "manual" },
    );
  const seed = async (owner: string, name = "Fieldwork") => {
    const store = new PostgresStore(owner);
    const project = await store.insert(
      "project",
      projectSchema.parse({
        name,
        origin: `https://${name.toLowerCase()}.example`,
      }),
    );
    const agent = await store.insert(
      "agent",
      agentSchema.parse({ projectId: project.id, name: "Checkout" }),
    );
    const runId = randomUUID();
    const now = new Date().toISOString();
    await pool.query(
      "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'run',$2,$3)",
      [
        owner,
        runId,
        JSON.stringify({
          id: runId,
          agentId: agent.id,
          state: "completed",
          createdAt: now,
          completedAt: now,
          snapshot: { agent, project },
        }),
      ],
    );
    return async (title: string, status: Finding["status"] = "confirmed") => {
      const id = randomUUID();
      const finding = {
        id,
        projectId: project.id,
        runId,
        createdAt: now,
        title,
        severity: "high",
        status,
        surface: "https://fieldwork.example/checkout",
        expected: "The order is placed.",
        actual: "Checkout rejects the saved address.",
        steps: "PRIVATE-STEPS",
        basis: "Saved addresses are supported.",
        verification: "Reproduced.",
        evidenceIds: [],
        fingerprint: id,
      };
      await pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'finding',$2,$3)",
        [owner, id, JSON.stringify(finding)],
      );
      await queueReportedFinding(store, finding);
      return id;
    };
  };
  const deliver = () => deliverPendingWebhooks(50, Date.now() + 30000);

  const clerk = clerkBuildFixture();
  const open = async (
    who: Person | undefined,
    width: number,
    colorScheme: "light" | "dark",
    workspace?: string,
  ) => {
    const context = await browser.newContext({
      viewport: { width, height: width === 390 ? 844 : 960 },
      colorScheme,
      reducedMotion: "reduce",
      hasTouch: width === 390,
      deviceScaleFactor: 2,
    });
    await context.route(`${clerk.issuer}/**`, (route) => route.abort());
    // Read before the session is signed. Clerk sends a browser to its own site
    // when the session is older than this.
    const signedInAt = String(Math.floor(Date.now() / 1000));
    if (who)
      await context.addCookies([
        { name: "__session", value: app!.token(who.id), url: origin },
        {
          name: "__client_uat",
          value: signedInAt,
          url: origin,
        },
        ...(workspace
          ? [{ name: "lux_workspace", value: workspace, url: origin }]
          : []),
      ]);
    return { context, page: await context.newPage() };
  };
  const audit = async (page: Page, name: string) => {
    const report = await checkPage(page, policy);
    const proof = await reviewUnmeasuredContrast(page, report.findings);
    const measured = new Set(proof.map((item) => item.selector));
    await page.screenshot({ path: `${output}/${name}.png` });
    await writeFile(
      `${output}/${name}.json`,
      JSON.stringify({ ...report, contrastProof: proof }, null, 2),
    );
    assert.deepEqual(
      report.findings.filter((finding) => !measured.has(finding.selector)),
      [],
      name,
    );
  };
  // The page an email opens looks like the homepage, not like the dashboard.
  const auditEmailPage = async (page: Page, name: string) => {
    for (const [width, height] of [
      [1440, 960],
      [390, 844],
    ] as const) {
      await page.setViewportSize({ width, height });
      const { failures, ...report } = await checkAccountPage(page, policy);
      await page.screenshot({ path: `${output}/${name}-${width}.png` });
      await writeFile(
        `${output}/${name}-${width}.json`,
        JSON.stringify(report, null, 2),
      );
      assert.deepEqual(failures, [], `${name}-${width}`);
    }
  };
  const openConnections = async (page: Page) => {
    // Test the callback dialog, whose panel stays the same height as
    // destinations are added. The inline page is covered by Connections.
    await page.goto(origin + "/?notification=cancelled");
    return page.getByRole("dialog", { name: "Connections", exact: true });
  };
  const openEmail = async (page: Page) => {
    const dialog = await openConnections(page);
    await dialog.getByRole("button", { name: /^Email/ }).click();
    await dialog.getByRole("heading", { name: "Other people" }).waitFor();
    return dialog;
  };

  // Personal workspace, in the browser: add, confirm, deliver.
  const alice = person();
  const report = await seed(alice.owner);
  for (const width of [390, 1440]) {
    const view = await open(alice, width, "light");
    const { page } = view;
    const email = width === 390;
    const target = email ? alice.email : "https://events.example.test/bugs";
    await page.route("**/api/account/webhooks", (route) =>
      route.fulfill({
        json: [
          { kind: email ? "email" : "automation", configured: true, target },
        ],
      }),
    );
    await page.route(
      "**/api/account/webhooks",
      (route) =>
        route.fulfill({
          status: 503,
          json: { error: "Destinations unavailable." },
        }),
      { times: 1 },
    );
    await page.route("**/api/account/webhook", (route) =>
      route.fulfill({ json: {} }),
    );
    if (email)
      await page.route("**/api/account/webhook/recipients", (route) =>
        route.fulfill({
          status: 503,
          json: { error: "Recipients unavailable." },
        }),
      );
    const panel = await openConnections(page);
    const failure = panel.getByText("Destinations unavailable.");
    await failure.waitFor();
    const alerts = panel
      .locator(".connections-group")
      .filter({ hasText: "Bug alerts" });
    const retry = alerts.getByRole("button", { name: "Try again" });
    await retry.waitFor();
    const icon = alerts
      .getByRole("button", { name: /^Webhook/ })
      .locator("svg")
      .first();
    const left = (await icon.boundingBox())!.x;
    for (const item of [failure, retry])
      assert.ok(Math.abs((await item.boundingBox())!.x - left) < 1);
    if (width === 390) assert.ok((await retry.boundingBox())!.height >= 40);
    const height = (await panel.boundingBox())!.height;
    const emailRow = panel.getByRole("button", { name: /^Email/ });
    await emailRow.waitFor();
    if (email) {
      await emailRow.getByText("Status unavailable").waitFor();
      await emailRow.click();
      await panel.getByRole("button", { name: "Turn on email alerts" }).click();
      await panel.getByText(`Sending new bugs to ${target}.`).waitFor();
      await panel.getByText("Recipients unavailable.").waitFor();
      await panel.getByRole("button", { name: "All connections" }).click();
      await panel
        .locator(".connections-item")
        .filter({ hasText: target })
        .waitFor();
    } else {
      await panel.getByRole("button", { name: /^Webhook/ }).click();
      await panel.getByLabel("Webhook URL").fill(target);
      await panel.getByLabel("Signing secret").fill("test-destination-secret");
      await panel.getByRole("button", { name: "Save destination" }).click();
      await panel.getByText(`Current destination: ${target}.`).waitFor();
    }
    assert.equal(await failure.count(), 0);
    assert.equal((await panel.boundingBox())!.height, height);
    await view.context.close();
  }
  const carol = address("carol"),
    dan = address("dan");
  const { context, page } = await open(alice, 1440, "dark");
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route(
    "**/api/deployments/github",
    (route) =>
      route.fulfill({
        json: {
          configured: true,
          installations: [{ installation_id: 1, account_login: "Shop" }],
          rules: [],
        },
      }),
    { times: 1 },
  );
  const repositories = "**/api/deployments/github/repositories?*";
  await page.route(
    repositories,
    (route) => route.fulfill({ json: { repositories: [], hasMore: false } }),
    { times: 1 },
  );
  await page.route(
    repositories,
    (route) =>
      route.fulfill({
        status: 503,
        json: { error: "Repositories unavailable." },
      }),
    { times: 1 },
  );
  const connections = await openConnections(page);
  await connections.getByRole("button", { name: /^GitHub\b/ }).click();
  const github = connections.locator(".deployment-settings");
  await github.getByText("Repositories unavailable.").waitFor();
  const emptyRepositories = github.getByText(
    "No repositories are available for this GitHub account.",
  );
  assert.equal(await emptyRepositories.count(), 0);
  await github.getByRole("button", { name: "Try again" }).click();
  await emptyRepositories.waitFor();
  const dialog = await openEmail(page);
  await audit(page, "empty-1440-dark");
  for (const email of [carol, dan]) {
    await dialog.getByLabel("Email address", { exact: true }).fill(email);
    await dialog.getByRole("button", { name: "Add person" }).click();
    await dialog
      .getByRole("button", { name: `Remove ${email}`, exact: true })
      .waitFor();
  }
  assert.equal(sentTo(carol).length, 1);
  const invitation = sentTo(carol)[0]!.message;
  assert.match(invitation.text, new RegExp(alice.email));
  assert(!JSON.stringify(await list(alice)).includes("token"));
  await report("Before anyone agreed");
  assert.equal(await deliver(), 0);
  assert.equal(sentTo(carol).length, 1, "no alert before confirming");

  const carolLink = linkFor(carol);
  for (let visit = 0; visit < 2; visit++)
    assert.equal((await fetch(carolLink)).status, 200);
  assert.deepEqual(
    (await list(alice)).map((item) => item.state),
    ["pending", "pending"],
  );
  checks.push("Opening the link, as mail scanners do, confirms nobody.");

  const visitor = await open(undefined, 1440, "dark");
  await visitor.page.goto(carolLink);
  await auditEmailPage(visitor.page, "confirm");
  await visitor.page.getByRole("button", { name: "Get alerts" }).click();
  await visitor.page
    .getByRole("heading", { name: "You get bugs by email" })
    .waitFor();
  await auditEmailPage(visitor.page, "confirmed");
  assert.equal((await act(linkFor(dan), "confirm")).status, 303);
  assert.deepEqual(
    (await list(alice)).map((item) => item.state),
    ["confirmed", "confirmed"],
  );
  await openEmail(page);
  await audit(page, "confirmed-list-1440-dark");
  checks.push(
    "A signed-out person confirms from the email; settings shows it.",
  );

  // Each person gets their own copy, for bugs found and nothing else.
  refused.add(dan);
  await report("Checkout rejects saved addresses");
  await queueCostAlert(
    new PostgresStore(alice.owner),
    "2026-12",
    100,
    2_000_000,
  );
  assert.equal(await deliver(), 1);
  assert.equal(sentTo(carol).length, 2);
  refused.clear();
  await pool.query(
    "UPDATE lux_webhook_deliveries SET next_attempt_at=now() WHERE owner=$1 AND status='pending'",
    [alice.owner],
  );
  assert.equal(await deliver(), 1);
  assert.equal(sentTo(carol).length, 2, "a retry repeats nobody else's alert");
  assert.equal(sentTo(dan).length, 2);
  const alert = sentTo(carol)[1]!;
  assert.deepEqual(alert.message.to, [carol]);
  assert.equal(
    alert.message.subject,
    "Bug found: Checkout rejects saved addresses",
  );
  assert.match(alert.message.text, /high · Fieldwork/);
  assert.match(alert.message.text, /Checkout rejects the saved address\./);
  assert(!/PRIVATE-STEPS|#finding/.test(alert.message.text));
  assert(!JSON.stringify(alert.message).includes(dan));
  assert.match(alert.key || "", /^alert\//);
  assert.equal(
    alert.message.headers?.["List-Unsubscribe-Post"],
    "List-Unsubscribe=One-Click",
  );
  checks.push(
    "Separate copies; a refused address retries alone; cost alerts stay out; no Lux link or steps.",
  );

  // Unsubscribing in one step from a mail app.
  await report("Queued before leaving");
  const oneClick = alert.message.headers["List-Unsubscribe"]!.slice(1, -1);
  const left = await fetch(oneClick, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "List-Unsubscribe=One-Click",
    redirect: "manual",
  });
  assert.equal(left.status, 200);
  assert.equal(await left.text(), "");
  assert.equal((await fetch(oneClick, { method: "POST" })).status, 200);
  assert.equal(await deliver(), 1, "only dan's queued alert remains");
  assert.equal(sentTo(carol).length, 2);
  assert.equal((await add(alice, carol)).status, 409);
  assert.equal((await add(alice, carol.replace("@", "+again@"))).status, 409);
  const carolRow = (await list(alice)).find((item) => item.email === carol)!;
  assert.equal(
    (await call(alice, `/account/webhook/recipients/${carolRow.id}`, "DELETE"))
      .status,
    409,
  );
  await visitor.page.goto(carolLink);
  await auditEmailPage(visitor.page, "unsubscribed");
  await visitor.page.getByRole("button", { name: "Subscribe again" }).click();
  await visitor.page.getByRole("button", { name: "Unsubscribe" }).click();
  await visitor.page
    .getByRole("heading", { name: "You won’t get bug alerts" })
    .waitFor();
  checks.push(
    "One-click and page unsubscribe drop queued alerts; the owner cannot add the person or an alias back; they can return themselves.",
  );

  // Links that must stop working.
  const erin = address("erin");
  await add(alice, erin);
  const oldLink = linkFor(erin);
  assert.equal((await add(alice, erin)).status, 201);
  const newLink = linkFor(erin);
  assert.notEqual(oldLink, newLink);
  await act(oldLink, "confirm");
  assert.equal(
    (await list(alice)).find((item) => item.email === erin)!.state,
    "pending",
  );
  await pool.query(
    "UPDATE lux_alert_recipients SET expires_at=now()-interval '1 minute' WHERE owner=$1 AND email=$2",
    [alice.owner, erin],
  );
  await act(newLink, "confirm");
  await visitor.page.goto(newLink);
  await visitor.page
    .getByRole("heading", { name: "This link expired" })
    .waitFor();
  await auditEmailPage(visitor.page, "expired");
  const erinRow = (await list(alice)).find((item) => item.email === erin)!;
  assert.equal(erinRow.state, "expired");
  // Every state at once, at both widths and themes.
  await add(alice, address("a-person-with-a-very-long-email-address-here"));
  for (const [width, theme] of releaseCases([1440, 390], [
    "light",
    "dark",
  ] as const)) {
    const view = await open(alice, width, theme);
    const panel = await openEmail(view.page);
    await panel.getByText("Link expired").waitFor();
    await panel.getByText("Unsubscribed").waitFor();
    // A scroll edge must not cut a button through its label.
    await panel
      .getByRole("heading", { name: "Other people" })
      .evaluate((heading) => heading.scrollIntoView({ block: "start" }));
    await audit(view.page, `all-states-${width}-${theme}`);
    await panel
      .getByRole("button", { name: "Add person" })
      .scrollIntoViewIfNeeded();
    await audit(view.page, `all-states-end-${width}-${theme}`);
    await view.context.unrouteAll({ behavior: "ignoreErrors" });
    await view.context.close();
  }
  for (const state of ["pending", "unsubscribed"] as const) {
    const phone = await open(undefined, 390, "dark");
    await phone.page.goto(
      state === "unsubscribed"
        ? carolLink
        : linkFor(
            (await list(alice)).find((item) => item.state === "pending")!.email,
          ),
    );
    await auditEmailPage(phone.page, `link-${state}`);
    await phone.context.unrouteAll({ behavior: "ignoreErrors" });
    await phone.context.close();
  }
  const again = await openEmail(page);
  // By keyboard, the focus goes on to the empty address field. A second Enter
  // there sends nothing and leaves the window open.
  await again
    .getByRole("button", { name: `Remove ${erin}`, exact: true })
    .focus();
  await page.keyboard.press("Enter");
  assert.ok(
    await again
      .getByLabel("Email address", { exact: true })
      .evaluate((field) => field === document.activeElement),
  );
  await page.keyboard.press("Enter");
  await again
    .getByRole("button", { name: `Remove ${erin}`, exact: true })
    .waitFor({ state: "detached" });
  assert.ok(await again.isVisible());
  // With an address typed, a second Enter must not invite that person.
  const field = again.getByLabel("Email address", { exact: true });
  const addPerson = again.getByRole("button", { name: "Add person" });
  const removed = address("removed");
  await field.fill(removed);
  await addPerson.click();
  const remove = again.getByRole("button", {
    name: `Remove ${removed}`,
    exact: true,
  });
  await remove.waitFor();
  const typed = address("typed");
  await field.fill(typed);
  const invited: string[] = [];
  const watch = (request: { method(): string; url(): string }) => {
    if (request.method() === "POST" && request.url().endsWith("/recipients"))
      invited.push(request.url());
  };
  page.on("request", watch);
  await remove.focus();
  await page.keyboard.press("Enter");
  await remove.waitFor({ state: "detached" });
  // While the list is busy, the form sends nothing anyway.
  await page.waitForFunction(
    () =>
      !document.querySelector<HTMLButtonElement>(
        ".email-recipients button[type=submit]",
      )!.disabled,
  );
  await page.keyboard.press("Enter");
  await page.waitForTimeout(300);
  assert.deepEqual(invited, [], "A second Enter must not invite anyone.");
  assert.equal(await field.inputValue(), typed);
  assert.equal(sentTo(typed).length, 0);
  page.off("request", watch);
  await field.fill("");
  await visitor.page.goto(newLink);
  await visitor.page
    .getByRole("heading", { name: "This link no longer works" })
    .waitFor();
  await auditEmailPage(visitor.page, "removed");
  assert.equal((await act(newLink)).status, 404);
  checks.push("Replaced, expired and removed links do not subscribe anyone.");

  // Destination settings leave outside people alone.
  await call(alice, "/account/webhook", "PUT", { kind: "email" });
  const destinations = (await call(alice, "/account/webhooks")).data;
  assert.deepEqual(
    destinations.map((item: { kind: string }) => item.kind),
    ["email"],
  );
  assert.equal(
    (await call(alice, "/account/webhook/test?kind=email", "POST", {})).status,
    200,
  );
  assert.equal(sentTo(alice.email).length, 1);
  const danBefore = sentTo(dan).length;
  await report("For the owner and dan");
  assert.equal(await deliver(), 2);
  assert.equal(sentTo(dan).length, danBefore + 1);
  // The account's 50 a day covers everyone.
  await pool.query(
    `INSERT INTO lux_webhook_deliveries(id,owner,webhook_id,finding_id,status,delivered_at)
     SELECT gen_random_uuid(),$1,id,gen_random_uuid(),'delivered',now() FROM lux_webhooks,generate_series(1,50) WHERE owner=$1 AND kind='email'`,
    [alice.owner],
  );
  await report("Past the limit");
  assert.equal(await deliver(), 0);
  assert.equal((await call(alice, "/account/webhook", "DELETE")).status, 200);
  assert.equal(
    (await list(alice)).find((item) => item.email === dan)!.state,
    "confirmed",
  );
  checks.push(
    "Outside people stay out of the destination list and survive its removal; 50 emails a day covers everyone.",
  );

  // Confirmation email limits.
  const frank = person();
  const target = address("target");
  assert.deepEqual(
    [
      (await add(frank, target)).status,
      (await add(frank, target)).status,
      (await add(person(), target.replace("@", "+x@"))).status,
      (await add(person(), target)).status,
    ],
    [201, 201, 201, 429],
  );
  const grace = person();
  const crowd = await Promise.all(
    Array.from({ length: 12 }, (_, index) =>
      add(grace, address(`crowd${index}`)),
    ),
  );
  assert.equal(crowd.filter((result) => result.status === 201).length, 10);
  assert.equal((await list(grace)).length, 10);
  for (const { id } of await list(grace))
    await call(grace, `/account/webhook/recipients/${id}`, "DELETE");
  const down = address("down");
  refused.add(down);
  assert.equal((await add(grace, down)).status, 502);
  refused.clear();
  assert.equal((await list(grace)).length, 0);
  let more = 0;
  for (let index = 0; index < 11; index++) {
    const email = address(`more${index}`);
    const result = await add(grace, email);
    if (result.status === 201) more++;
    else assert.equal(result.status, 429);
    const row = (await list(grace)).find((item) => item.email === email);
    if (row)
      await call(grace, `/account/webhook/recipients/${row.id}`, "DELETE");
  }
  assert.equal(more, 9, "removed and failed emails still count toward 20");
  checks.push(
    "At most 3 confirmation emails a day for one address, 20 for one account and 10 people at once, even in parallel or after removal and failure.",
  );
  await pool.query(
    `INSERT INTO lux_alert_recipients(id,owner,email,token_hash,created_by,emailed_for,expires_at,removed_at)
     SELECT gen_random_uuid(),'clerk:bulk'||n,'bulk'||n||'@example.test','bulk'||n,'x','clerk:bulk'||n,now(),now() FROM generate_series(1,100) n`,
  );
  assert.equal((await add(person(), address("total"))).status, 429);
  await pool.query(
    "DELETE FROM lux_alert_recipients WHERE owner LIKE 'clerk:bulk%'",
  );
  checks.push("Lux stops confirmation emails at its total daily limit.");

  // One person per project, and one for every project.
  const nina = person();
  const store = new PostgresStore(nina.owner);
  const reportLux = await seed(nina.owner, "Lux");
  const reportDocs = await seed(nina.owner, "Docs");
  const projectNamed = async (name: string) =>
    (await store.list("project")).find((item) => item.name === name)!.id;
  const luxId = await projectNamed("Lux"),
    docsId = await projectNamed("Docs");
  const luxInbox = address("lux"),
    docsInbox = address("docs"),
    everyInbox = address("every");
  const scoped = (email: string, options: object) =>
    call(nina, "/account/webhook/recipients", "POST", { email, ...options });
  assert.equal(
    (await scoped(luxInbox, { projectIds: [randomUUID()] })).status,
    404,
  );
  assert.equal((await scoped(luxInbox, { projectIds: [] })).status, 400);
  await scoped(luxInbox, { projectIds: [luxId] });
  await scoped(docsInbox, { projectIds: [docsId] });
  await scoped(everyInbox, {});
  for (const [theme, width] of releaseCases(
    ["light", "dark"] as const,
    [1440, 390],
  )) {
    const view = await open(nina, width, theme);
    const panel = await openEmail(view.page);
    await panel.getByText("Docs", { exact: true }).waitFor();
    await panel.getByText("Lux", { exact: true }).waitFor();
    await panel
      .getByRole("heading", { name: "Other people" })
      .evaluate((heading) => heading.scrollIntoView({ block: "start" }));
    await audit(view.page, `projects-${width}-${theme}`);
    if (width === 1440 && theme === "light") {
      await panel
        .getByRole("button", { name: `Resend link to ${docsInbox}` })
        .click();
      await view.page.getByText(`Confirmation sent to ${docsInbox}.`).waitFor();
    }
    await view.context.unrouteAll({ behavior: "ignoreErrors" });
    await view.context.close();
  }
  for (const email of [luxInbox, docsInbox, everyInbox])
    await act(linkFor(email), "confirm");
  const subjects = (email: string) =>
    sentTo(email)
      .map(({ message }) => message.subject)
      .filter((subject) => !subject.startsWith("Confirm "));
  await reportLux("Lux confirmed");
  await reportDocs("Docs suspected", "suspected");
  assert.equal(await deliver(), 4);
  assert.deepEqual(subjects(luxInbox), ["Bug found: Lux confirmed"]);
  assert.deepEqual(subjects(docsInbox), ["Bug found: Docs suspected"]);
  assert.deepEqual(subjects(everyInbox).sort(), [
    "Bug found: Docs suspected",
    "Bug found: Lux confirmed",
  ]);
  await pool.query("DELETE FROM lux_records WHERE owner=$1 AND id=$2", [
    nina.owner,
    luxId,
  ]);
  await reportDocs("After Lux was deleted");
  assert.equal(await deliver(), 2);
  assert.equal(subjects(luxInbox).length, 1);
  checks.push(
    "People get only their projects' bugs, and resending keeps the choice.",
  );

  // An agent needs the owner's approval; it cannot approve itself.
  const bearer = `lux_${randomBytes(32).toString("base64url")}`;
  const heidi = person();
  await pool.query(
    "INSERT INTO lux_customer_tokens(id,owner,name,token_hash,scopes,expires_at) VALUES($1,$2,'Helper',$3,$4,now()+interval '1 hour')",
    [
      randomUUID(),
      heidi.owner,
      digest(bearer),
      ["read", "write", "credentials"],
    ],
  );
  const agentTarget = address("agent-target");
  await seed(heidi.owner, "Storefront");
  const heidiProject = (
    await new PostgresStore(heidi.owner).list("project")
  )[0]!.id;
  const agentCall = async (path: string, method = "GET", body?: unknown) => {
    const response = await fetch(`${origin}/api/v1${path}`, {
      method,
      headers: {
        authorization: `Bearer ${bearer}`,
        "content-type": "application/json",
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, data: await response.json() };
  };
  const agentAdd = () =>
    agentCall("/account/webhook/recipients", "POST", {
      email: agentTarget,
      projectIds: [heidiProject],
    });
  const asked = await agentAdd();
  assert.equal(asked.status, 403);
  assert.equal(asked.data.approval.action, "alert.recipient");
  assert.equal(sentTo(agentTarget).length, 0);
  const approver = await open(heidi, 1440, "dark");
  await approver.page.goto(asked.data.approval.url);
  await approver.page.getByText(agentTarget).waitFor();
  await approver.page.getByText("Storefront").waitFor();
  await approver.page.getByRole("button", { name: "Approve" }).click();
  await approver.page.getByRole("status").waitFor();
  await approver.context.unrouteAll({ behavior: "ignoreErrors" });
  await approver.context.close();
  assert.equal((await agentAdd()).status, 201);
  assert.equal(sentTo(agentTarget).length, 1);
  const agentList = await agentCall("/account/webhook/recipients");
  assert.equal(agentList.data.recipients[0].state, "pending");
  assert.equal(
    (
      await agentCall(
        `/account/webhook/recipients/${agentList.data.recipients[0].id}`,
        "DELETE",
      )
    ).status,
    200,
  );
  checks.push(
    "An agent adds a person only after approval, then lists and removes.",
  );

  // Company workspace: admins manage it, other members cannot see it.
  const admin = person(),
    member = person();
  const workspace = (await call(admin, "/workspaces", "POST", { name: "Acme" }))
    .data.owner as string;
  const invite = await call(
    admin,
    "/workspace/invitations",
    "POST",
    { email: member.email, role: "operator" },
    workspace,
  );
  assert.equal(
    (
      await call(member, "/workspace/invitations/accept", "POST", {
        token: invite.data.token,
      })
    ).status,
    200,
  );
  const ivan = address("ivan");
  assert.equal((await add(admin, ivan, workspace)).status, 201);
  assert(!sentTo(ivan)[0]!.message.text.includes("Acme"));
  await act(linkFor(ivan), "confirm");
  assert.equal((await list(admin, workspace))[0]!.state, "confirmed");
  assert.deepEqual(await list(admin), [], "personal list stays separate");
  assert.equal((await add(member, address("no"), workspace)).status, 403);
  assert.equal(
    (
      await call(
        member,
        "/account/webhook/recipients",
        "GET",
        undefined,
        workspace,
      )
    ).status,
    403,
  );
  const ivanRow = (await list(admin, workspace))[0]!;
  assert.equal(
    (
      await call(
        member,
        `/account/webhook/recipients/${ivanRow.id}`,
        "DELETE",
        undefined,
        workspace,
      )
    ).status,
    403,
  );
  assert.equal(
    (await call(alice, `/account/webhook/recipients/${ivanRow.id}`, "DELETE"))
      .status,
    404,
  );
  await (
    await seed(workspace)
  )("Company bug");
  assert.equal(await deliver(), 1);
  assert.equal(sentTo(ivan).at(-1)!.message.subject, "Bug found: Company bug");
  for (const [who, width] of releaseCases(
    ["admin", "member"] as const,
    [1440, 390],
  )) {
    if (who === "admin") {
      const adminView = await open(admin, width, "light", workspace);
      const panel = await openEmail(adminView.page);
      await panel.getByText(ivan).waitFor();
      await audit(adminView.page, `company-admin-${width}`);
      await adminView.context.unrouteAll({ behavior: "ignoreErrors" });
      await adminView.context.close();
      continue;
    }
    const memberView = await open(member, width, "light", workspace);
    await memberView.page.goto(origin);
    await openSettingsMenu(memberView.page);
    await memberView.page
      .getByText("Log out", { exact: true })
      .filter({ visible: true })
      .first()
      .waitFor();
    assert.equal(
      await memberView.page.getByText("Connections", { exact: true }).count(),
      0,
    );
    await memberView.page.screenshot({
      path: `${output}/company-member-${width}.png`,
    });
    await memberView.page.route("**/api/deployments/github", (route) =>
      route.fulfill({
        status: 403,
        json: { error: "Deployment access denied." },
      }),
    );
    await memberView.page.goto(
      `${origin}/?github=connected&agentId=${randomUUID()}`,
    );
    const connections = memberView.page.getByRole("dialog", {
      name: "Connections",
    });
    await connections.getByText("Deployment access denied.").waitFor();
    assert.equal(
      await connections.getByRole("button", { name: "Try again" }).count(),
      0,
    );
    if (width === 390)
      await connections
        .getByRole("button", { name: "All connections" })
        .click();
    await connections.getByRole("button", { name: /^Webhook/ }).waitFor();
    const notice = connections.getByText("An admin manages bug alerts.");
    await notice.waitFor();
    assert.equal(
      await notice.evaluate((element) => getComputedStyle(element).color),
      await connections
        .getByText("Bug alerts", { exact: true })
        .evaluate((element) => getComputedStyle(element).color),
    );
    assert.equal(
      await connections.getByRole("button", { name: "Try again" }).count(),
      0,
    );
    assert.equal(
      await connections
        .getByText("Your workspace role does not permit this operation.")
        .count(),
      0,
    );
    assert.equal(
      await connections.getByRole("button", { name: /^Email/ }).count(),
      0,
    );
    await memberView.context.unrouteAll({ behavior: "ignoreErrors" });
    await memberView.context.close();
  }
  checks.push(
    "Company admins manage outside people; an operator gets 403 and no Connections; workspaces stay separate.",
  );

  const { requestAccountDeletion } = await import("../src/account-openai.ts");
  await requestAccountDeletion(new PostgresStore(alice.owner));
  const kept = await pool.query(
    "SELECT (SELECT count(*) FROM lux_alert_recipients WHERE owner=$1)::int+(SELECT count(*) FROM lux_webhooks WHERE owner=$1)::int AS n",
    [alice.owner],
  );
  assert.equal(kept.rows[0].n, 0);
  assert.equal((await act(linkFor(dan), "confirm")).status, 303);
  checks.push("Deleting the account deletes every address.");

  // This fixture blocks Clerk's script, so only that failure is expected.
  assert.deepEqual(
    errors.filter((message) => !message.includes("failed_to_load_clerk_js")),
    [],
  );
  await visitor.context.unrouteAll({ behavior: "ignoreErrors" });
  await visitor.context.close();
  await context.unrouteAll({ behavior: "ignoreErrors" });
  await context.close();
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify(
      {
        passed: true,
        command:
          "bun run build && LC_ALL=en_US.UTF-8 TMPDIR=/tmp node test/alert-recipients-browser.ts",
        source:
          "Browser and REST -> production Next server -> PostgreSQL -> delivery queue -> local email provider fixture.",
        checks,
        sampleConfirmation: invitation.text.replace(/token=\S+/, "token=…"),
        sampleAlert: alert.message.text.replace(/token=\S+/, "token=…"),
      },
      null,
      2,
    ),
  );
  console.log(checks.join("\n"));
} finally {
  await browser.close();
  await appDatabase()
    .end()
    .catch(() => undefined);
  await app?.close();
  await database.close();
  provider.closeAllConnections();
  provider.close();
}
