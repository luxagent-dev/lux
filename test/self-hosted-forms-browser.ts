// Failures: on a self-hosted server, someone submits sign-in, an invitation, a
// password reset or a password change before the page's scripts have loaded,
// and gets a server error or nothing at all; a mistake gives an error page
// instead of the form's own message; another site can submit these forms; or an
// address that holds an invitation or reset token reaches another site.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { chromium, type BrowserContext, type Page } from "playwright";
import { performanceDatabase } from "./performance-database.ts";
import { startProductionApp } from "./production-app.ts";
import { digest } from "../src/secrets.ts";

const database = await performanceDatabase();
const { pool } = database;
const checks: string[] = [];
const referers: (string | undefined)[] = [];
// Another site, on another host name, that records who sent people to it.
const elsewhere = createServer((request, response) => {
  referers.push(request.headers.referer);
  // An inline icon keeps the browser from sending this page's own address
  // back to it when fetching /favicon.ico.
  response
    .setHeader("Content-Type", "text/html")
    .end('<link rel="icon" href="data:,"><h1>Elsewhere</h1>');
});
await new Promise<void>((done) => elsewhere.listen(0, "127.0.0.1", done));
const other = `http://127.0.0.1:${(elsewhere.address() as AddressInfo).port}`;
const browser = await chromium.launch();
let app: Awaited<ReturnType<typeof startProductionApp>> | undefined;
try {
  const email = "ana@forms.test";
  const [first, second, third] = [1, 2, 3].map(
    (n) => `${n}-${randomBytes(12).toString("hex")}`,
  ) as [string, string, string];
  const invitation = randomBytes(32).toString("base64url");
  const reset = randomBytes(32).toString("base64url");
  const workspace = `workspace:${randomUUID()}`;
  await pool.query(
    "INSERT INTO lux_workspaces(owner,name,owner_actor) VALUES($1,$2,'local:owner')",
    [workspace, "Harbor".repeat(14)],
  );
  await pool.query(
    "INSERT INTO lux_workspace_members(id,owner,actor,email,role) VALUES($1,$2,'local:owner','owner@forms.test','admin')",
    [randomUUID(), workspace],
  );
  await pool.query(
    "INSERT INTO lux_workspace_invitations(id,owner,email,token_hash,created_by,expires_at,role) VALUES($1,$2,$3,$4,'local:owner',now()+interval '1 day','operator')",
    [randomUUID(), workspace, email, digest(invitation)],
  );
  const ownerPassword = randomBytes(18).toString("base64url");
  app = await startProductionApp(".", {
    DATABASE_URL: database.url,
    LUX_IDENTITY: "local",
    LUX_OWNER_EMAIL: "owner@forms.test",
    LUX_OWNER_PASSWORD: ownerPassword,
  });
  const { origin } = app;
  const invitePath = `/?workspaceInvite=${invitation}`;
  const signUp = `${origin}/sign-up?redirect_url=${encodeURIComponent(invitePath)}`;

  // The page as it is until its scripts arrive.
  const early = async () => {
    const context = await browser.newContext();
    await context.route("**/*", (route) =>
      route.request().resourceType() === "script"
        ? route.abort()
        : route.continue(),
    );
    return { context, page: await context.newPage() };
  };
  const submit = async (
    page: Page,
    url: string,
    fields: Record<string, string>,
    button: string,
  ) => {
    await page.goto(url, { waitUntil: "domcontentloaded" });
    for (const [label, value] of Object.entries(fields))
      await page.getByLabel(label, { exact: true }).fill(value);
    const posted = page.waitForResponse(
      (response) => response.request().method() === "POST",
      { timeout: 5000 },
    );
    await page.getByRole("button", { name: button }).click();
    const response = await posted;
    assert(response.status() < 400, `${button}: ${response.status()}`);
  };
  const signedIn = async (context: BrowserContext) =>
    (await context.cookies()).some((cookie) => cookie.name === "lux_session");

  const invited = await early();
  await invited.page.goto(signUp);
  const subtitle = invited.page.getByText(/To join Harbor/);
  for (const width of [320, 390, 1440]) {
    await invited.page.setViewportSize({ width, height: 900 });
    assert(
      await subtitle.evaluate(
        (text) =>
          text.scrollWidth <= text.clientWidth &&
          document.documentElement.scrollWidth <= innerWidth,
      ),
      `Invitation overflows at ${width}px`,
    );
  }
  checks.push("A long workspace name wraps on the invitation");
  await submit(
    invited.page,
    signUp,
    { Password: "too-short" },
    "Create account",
  );
  await invited.page
    .getByRole("alert")
    .getByText(/at least/)
    .waitFor();
  await submit(invited.page, signUp, { Password: first }, "Create account");
  await invited.page.waitForURL(origin + invitePath);
  assert(await signedIn(invited.context));
  checks.push("An invited person makes an account");

  const existing = await early();
  await submit(existing.page, signUp, { Password: first }, "Create account");
  await existing.page
    .getByText("This email has an account.", { exact: false })
    .waitFor();
  assert.equal(
    await existing.page
      .locator('input[aria-invalid="true"]')
      .getAttribute("name"),
    "email",
  );
  await existing.page.locator('input[name="email"]:focus').waitFor();
  await existing.context.close();
  checks.push("An existing account points to the invited email");

  const password = `${origin}/account/password`;
  await submit(
    invited.page,
    password,
    { "Current password": "wrong-password", "New password": second },
    "Change password",
  );
  const invalid = invited.page.locator('input[aria-invalid="true"]');
  await invited.page.getByRole("alert").waitFor();
  assert.equal(await invalid.getAttribute("name"), "current_password");
  await invited.page.locator('input[name="current_password"]:focus').waitFor();
  await submit(
    invited.page,
    password,
    { "Current password": first, "New password": "short" },
    "Change password",
  );
  await invited.page
    .getByRole("alert")
    .getByText(/at least/)
    .waitFor();
  assert.equal(await invalid.getAttribute("name"), "password");
  await invited.page.locator('input[name="password"]:focus').waitFor();
  checks.push("Only the incorrect password field is marked invalid");
  await submit(
    invited.page,
    password,
    { "Current password": first, "New password": second },
    "Change password",
  );
  await invited.page
    .getByRole("heading", { name: "Password changed" })
    .waitFor();
  await invited.context.close();
  checks.push("They change their password");

  const returning = await early();
  const signIn = `${origin}/sign-in?redirect_url=${encodeURIComponent("/account/password")}`;
  await submit(
    returning.page,
    signIn,
    { Email: email, Password: first },
    "Sign in",
  );
  await returning.page
    .getByRole("alert")
    .getByText("That email and password don't match.")
    .waitFor();
  assert(!(await signedIn(returning.context)));
  await submit(
    returning.page,
    signIn,
    { Email: email, Password: second },
    "Sign in",
  );
  await returning.page.waitForURL(password);
  await returning.context.close();
  checks.push(
    "They sign in, after one mistake, and reach the page they wanted",
  );

  // Give the reset and scripted forms their own account so the earlier
  // password checks cannot affect them.
  const resetId = randomUUID();
  const resetEmail = "bea@forms.test";
  await pool.query(
    "INSERT INTO lux_local_people(id,email,sign_in_revision) VALUES($1,$2,$3)",
    [resetId, resetEmail, randomUUID()],
  );
  await pool.query(
    "INSERT INTO lux_local_password_resets(id,person_id,token_hash,expires_at) SELECT $1,id,$2,now()+interval '1 hour' FROM lux_local_people WHERE email=$3",
    [randomUUID(), digest(reset), resetEmail],
  );
  const resetPage = `${origin}/reset-password?token=${reset}`;

  // Browsers ask the page's own policy before telling a site where someone
  // came from. Follow a link and load a picture from each page with a token.
  const leaving = await browser.newPage();
  for (const url of [signUp, `${origin}/sign-in`, resetPage]) {
    await leaving.goto(url);
    // Nothing leads to the hosted service's site from here.
    assert.deepEqual(
      await leaving
        .locator("header a, footer a")
        .evaluateAll((links) => links.map((link) => link.getAttribute("href"))),
      ["#content", "/"],
      url,
    );
  }
  for (const url of [signUp, resetPage]) {
    const before = referers.length;
    await leaving.goto(url);
    await leaving.evaluate(async (address) => {
      const picture = new Image();
      await new Promise((done) => {
        picture.onload = picture.onerror = done;
        picture.src = `${address}/picture`;
      });
      const link = document.createElement("a");
      link.href = address;
      link.textContent = "Leave";
      // Under the page, where neither its bar nor React touches it.
      document.body.append(link);
    }, other);
    await leaving.getByRole("link", { name: "Leave" }).click();
    await leaving.getByRole("heading", { name: "Elsewhere" }).waitFor();
    assert(referers.length >= before + 2);
  }
  await leaving.close();
  assert.deepEqual([...new Set(referers)], [undefined]);
  checks.push("Another site never learns the address, or its token");

  for (const required of [false, true]) {
    const server = await startProductionApp(".", {
      DATABASE_URL: database.url,
      LUX_IDENTITY: "local",
      LUX_OWNER_EMAIL: "owner@forms.test",
      LUX_OWNER_PASSWORD: randomUUID(),
      LUX_OIDC_ISSUER: "https://id.forms.test",
      LUX_OIDC_CLIENT_ID: "forms",
      LUX_OIDC_CLIENT_SECRET: randomUUID(),
      LUX_OIDC_NAME: "Harbor",
      LUX_REQUIRE_SSO: String(required),
    });
    try {
      const fragment = "#findings?severity=high";
      const start = (path: string) =>
        "/sso/start?redirect_url=" + encodeURIComponent(path);
      const before = await early();
      await before.page.goto(server.origin + "/" + fragment);
      const link = (page: Page) =>
        page.getByRole("link", { name: "Continue with Harbor" });
      assert.equal(await link(before.page).getAttribute("href"), start("/"));
      await before.context.close();

      const page = await browser.newPage({
        viewport: { width: required ? 390 : 1440, height: 844 },
      });
      const filtered = link(page).and(
        page.locator(`[href="${start("/" + fragment)}"]`),
      );
      await page.goto(server.origin + "/" + fragment + "&q=words&search=words");
      await filtered.waitFor();
      if (required) {
        await page
          .getByRole("link", { name: "Sign in with a password" })
          .click();
        await page.getByLabel("Password", { exact: true }).waitFor();
        await filtered.waitFor();
        await page.goto(server.origin + "/sign-in?password=owner" + fragment);
        await filtered.waitFor();
      }
      await page.goto(signUp.replace(origin, server.origin) + fragment);
      assert.equal(await link(page).getAttribute("href"), start(invitePath));

      // The owner made this link before the server required single sign-on.
      if (required) {
        for (const token of [reset, randomUUID()]) {
          await page.goto(`${server.origin}/reset-password?token=${token}`);
          assert.equal(await page.getByLabel("New password").count(), 0);
          assert.equal(await page.getByText(/Ask the server owner/).count(), 0);
          assert.equal(
            await page
              .getByRole("main")
              .getByRole("link", { name: "Sign in" })
              .getAttribute("href"),
            "/sign-in",
          );
        }
        checks.push("Reset links offer sign-in when passwords are off");
      }
      await page.close();
    } finally {
      server.close();
    }
  }

  checks.push("Single sign-on keeps filters and honors explicit invitations");

  const forgot = await early();
  await submit(
    forgot.page,
    resetPage,
    { "New password": third },
    "Save password",
  );
  await forgot.page.waitForURL((url) => url.pathname === "/");
  assert(await signedIn(forgot.context));
  await forgot.context.close();
  checks.push("They set a new password from a reset link");

  // The right email and password, sent from somewhere else.
  const html = await (await fetch(`${origin}/sign-in`)).text();
  const hidden = [...html.matchAll(/<input[^>]*type="hidden"[^>]*>/g)].map(
    ([input]) => [
      /name="([^"]*)"/.exec(input)![1]!,
      (/value="([^"]*)"/.exec(input)?.[1] ?? "").replaceAll("&quot;", '"'),
    ],
  );
  assert(hidden.some(([name]) => name!.startsWith("$ACTION")));
  const post = (from: string) => {
    const form = new FormData();
    for (const [name, value] of hidden) form.append(name!, value!);
    form.append("email", resetEmail);
    form.append("password", third);
    return fetch(`${origin}/sign-in`, {
      method: "POST",
      body: form,
      headers: { origin: from },
      redirect: "manual",
    });
  };
  const own = await post(origin);
  assert.equal(own.status, 303);
  assert.match(own.headers.get("set-cookie") ?? "", /lux_session=/);
  for (const from of ["null", other]) {
    const refused = await post(from);
    assert.equal(refused.status, 500, from);
    assert.equal(refused.headers.get("set-cookie"), null, from);
  }
  checks.push("Another site cannot submit the form");

  // And once the scripts have loaded.
  const context = await browser.newContext();
  const page = await context.newPage();
  const slug = (
    await pool.query("SELECT lux_workspace_slug($1) AS slug", [
      "local:" + resetId,
    ])
  ).rows[0].slug;
  const filters = "?severity=high&snooze=all";
  const destination = "/" + slug + "/findings" + filters;
  const words = "search=coupon";
  for (const [link, documentPath, landing] of [
    [destination, destination, destination],
    ["/#findings" + filters + "&" + words, "/", destination + "#?" + words],
  ] as const) {
    const filtered = await browser.newPage();
    await filtered.goto(origin + link);
    await filtered.getByLabel("Email", { exact: true }).fill(resetEmail);
    await filtered.getByLabel("Password", { exact: true }).fill(third);
    const documents: string[] = [];
    filtered.on("request", (request) => {
      if (
        request.isNavigationRequest() &&
        request.frame() === filtered.mainFrame()
      )
        documents.push(request.url());
    });
    await filtered.getByRole("button", { name: "Sign in" }).click();
    await filtered.locator('[data-inbox-ready="true"]').waitFor();
    await filtered.waitForURL(origin + landing);
    assert.equal(filtered.url(), origin + landing);
    assert.deepEqual(documents, [origin + documentPath]);
    await filtered.close();
  }
  checks.push(
    "Signing in with a password keeps the filters and search in one load",
  );

  const signInAgain = async () => {
    await page.getByLabel("Email", { exact: true }).fill(resetEmail);
    await page.getByLabel("Password", { exact: true }).fill(third);
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.waitForURL(password);
  };
  await page.goto(signIn);
  await signInAgain();
  // A full navigation can hide a swallowed redirect by checking the session
  // again. Submit the hydrated form after this browser loses its cookie.
  await context.clearCookies();
  await page.getByLabel("Current password").fill(third);
  await page.getByLabel("New password").fill(first);
  await page.getByRole("button", { name: "Change password" }).click();
  await page.waitForURL(signIn);
  await signInAgain();
  checks.push("An expired session returns to Change password after sign-in");

  // Lose the account lookup for one submission, then retry on the same form.
  await page.getByLabel("Current password").fill(third);
  await page.getByLabel("New password").fill(first);
  await pool.query("ALTER TABLE lux_local_people RENAME TO unavailable_people");
  try {
    await page.getByRole("button", { name: "Change password" }).click();
    await page.getByText("That didn't work. Try again in a minute.").waitFor();
    assert(await page.getByLabel("Current password").isVisible());
  } finally {
    await pool.query(
      "ALTER TABLE unavailable_people RENAME TO lux_local_people",
    );
  }
  checks.push("A failed account lookup keeps the password form open");
  for (const [current, next, field] of [
    ["wrong", first, "current_password"],
    [third, "short", "password"],
  ] as const) {
    await page.getByLabel("Current password").fill(current);
    await page.getByLabel("New password").fill(next);
    await page.getByRole("button", { name: "Change password" }).click();
    await page
      .locator(`input[name="${field}"][aria-invalid=true]:focus`)
      .waitFor();
  }
  checks.push("Focus moves to the password that needs correcting");
  await page.getByLabel("Current password").fill(third);
  await page.getByLabel("New password").fill(first);
  await page.getByRole("button", { name: "Change password" }).click();
  await page.getByRole("heading", { name: "Password changed" }).waitFor();
  assert.equal(page.url(), password);
  checks.push("Signing in and changing a password work with scripts too");

  const people = `${origin}/admin/people`;
  await page.goto(people);
  await page.getByRole("heading", { name: "Admin access required" }).waitFor();
  assert.equal(await page.getByRole("table").count(), 0);
  await context.close();

  // Keep both targets separate from the password checks above.
  const resetTarget = "reset@forms.test";
  const removeTarget = "remove@forms.test";
  for (const address of [resetTarget, removeTarget]) {
    await pool.query(
      "INSERT INTO lux_local_people(id,email,sign_in_revision) VALUES($1,$2,$3)",
      [randomUUID(), address, randomUUID()],
    );
  }
  const owner = await browser.newPage();
  await submit(
    owner,
    `${origin}/sign-in?redirect_url=${encodeURIComponent("/admin/people")}`,
    { Email: "owner@forms.test", Password: ownerPassword },
    "Sign in",
  );
  await owner.waitForURL(people);
  const rows = owner.getByRole("row");
  await rows
    .filter({ hasText: resetTarget })
    .getByRole("button", { name: "Create reset link" })
    .click();
  const link = await owner
    .getByLabel(`Reset link for ${resetTarget}`)
    .inputValue();
  assert.equal(new URL(link).pathname, "/reset-password");
  assert(new URL(link).searchParams.get("token"));

  const removed = rows.filter({ hasText: removeTarget });
  await removed.getByRole("button", { name: "Remove" }).click();
  // Lose the response after removal so the page asks the server for the list.
  await owner.route(
    people,
    async (route) => {
      await route.fetch();
      await route.abort();
    },
    { times: 1 },
  );
  await owner
    .getByRole("alertdialog")
    .getByRole("button", { name: "Remove", exact: true })
    .click();
  await removed.waitFor({ state: "detached" });
  await rows.filter({ hasText: resetTarget }).waitFor();
  checks.push(
    "Only the owner can open People, create a reset link and remove a person",
  );
  console.log(checks.map((check) => `ok - ${check}`).join("\n"));
} catch (error) {
  console.error(`Passed before failing: ${checks.join("; ") || "none"}`);
  throw error;
} finally {
  await browser.close();
  app?.close();
  elsewhere.close();
  await database.close();
}
