// A slow acceptance must identify the queue action. A temporary failure
// keeps the original invitation available for a retry without a reload.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chromium } from "playwright";
import { clerkBuildFixture } from "./clerk-build-fixture.ts";
import { createHostedHTTPFixture } from "./hosted-http-fixture.ts";

const app = await createHostedHTTPFixture({ LUX_RUNTIME: "local" });
const browser = await chromium.launch();
const { origin, pool } = app;
const user = () => "user_token_email_" + randomUUID();
const address = (id: string) =>
  id.slice("user_token_email_".length) + "@example.test";
const slug = async (owner: string) =>
  (await pool.query("SELECT lux_workspace_slug($1) AS slug", [owner])).rows[0]
    .slug as string;
async function post(
  actor: string,
  path: string,
  body: unknown,
  workspace = "",
) {
  const { cookie } = app.headers(actor);
  const headers = {
    origin,
    cookie: workspace ? cookie + "; lux_workspace=" + workspace : cookie,
  };
  const { csrf } = await (
    await fetch(origin + "/api/state", { headers })
  ).json();
  const response = await fetch(origin + "/api" + path, {
    method: "POST",
    headers: {
      ...headers,
      "content-type": "application/json",
      "x-lux-csrf": csrf,
    },
    body: JSON.stringify(body),
  });
  const data = await response.json();
  assert(response.ok, path + ": " + JSON.stringify(data));
  return { status: response.status, data };
}
async function open(guest: string, workspace: string, width: number) {
  const context = await browser.newContext({
    viewport: { width, height: width === 390 ? 844 : 960 },
    colorScheme: "light",
    reducedMotion: "reduce",
    hasTouch: width === 390,
  });
  await context.route(clerkBuildFixture().issuer + "/**", (route) =>
    route.abort(),
  );
  await context.addCookies(
    [
      { name: "__session", value: app.token(guest) },
      { name: "__client_uat", value: String(Math.floor(Date.now() / 1000)) },
      { name: "lux_workspace", value: workspace },
    ].map((cookie) => ({ ...cookie, url: origin })),
  );
  return { context, page: await context.newPage() };
}
try {
  const admin = user();
  const company = (await post(admin, "/workspaces", { name: "Northwind" })).data
    .owner;
  const agents = origin + "/" + (await slug(company)) + "/agents";
  const shared = origin + "/" + (await slug("clerk:" + admin)) + "/findings";
  for (const [width, openAgents] of [
    [390, false],
    [1440, false],
    [1440, true],
  ] as const) {
    const guest = user();
    const email = address(guest);
    const membership = await post(
      admin,
      "/workspace/invitations",
      { email, role: "viewer" },
      company,
    );
    assert.equal(
      (
        await post(guest, "/workspace/invitations/accept", {
          token: membership.data.token,
        })
      ).status,
      200,
    );
    const invitation = await post(
      admin,
      "/findings/team/invites",
      { email, role: "member" },
      "",
    );
    assert.equal(invitation.status, 201);
    const token = new URL(invitation.data.inviteUrl).searchParams.get("token")!;
    const { page, context } = await open(guest, company, width);
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      const accept = "**/api/findings/team/invites/accept";
      if (openAgents)
        await page.route(accept, async (route) => {
          await held;
          await route.fallback();
        });
      const joined = page.waitForResponse(accept);
      const queue =
        !openAgents &&
        page.waitForResponse(
          (response) =>
            response.url().endsWith("/api/findings/search") &&
            response.request().postDataJSON()?.workspaceOwner ===
              "clerk:" + admin,
        );
      await page.goto(
        openAgents
          ? origin + "/northwind/findings?findingInvite=" + token
          : origin + "/?findingInvite=" + token + "#findings",
      );
      if (openAgents) {
        await page
          .getByRole("status")
          .filter({ hasText: "Joining the findings queue" })
          .waitFor();
        await page.getByRole("link", { name: "Agents", exact: true }).click();
        await page.waitForURL(agents);
        release();
      }
      assert.equal((await joined).status(), 200);
      await page.getByText("You joined the finding queue.").waitFor();
      if (queue) assert.equal((await queue).status(), 200);
      await page.waitForURL(openAgents ? agents : shared);
      assert.equal(page.url(), openAgents ? agents : shared);
      assert(!new URL(page.url()).searchParams.has("findingInvite"));
      assert.equal(
        (await context.cookies()).find(
          (cookie) => cookie.name === "lux_workspace",
        )?.value || "",
        openAgents ? company : "",
      );
    } finally {
      release();
      await page.unrouteAll({ behavior: "wait" });
      await context.close();
    }
  }
  for (const [width, openSearch] of [
    [390, true],
    [1440, true],
    [390, false],
    [1440, false],
  ] as const) {
    const owner = user();
    const guest = user();
    const invitation = await post(
      owner,
      "/findings/team/invites",
      { email: address(guest), role: "member" },
      "",
    );
    assert.equal(invitation.status, 201);
    const token = new URL(invitation.data.inviteUrl).searchParams.get("token")!;
    const { page, context } = await open(guest, "", width);
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      page.setDefaultTimeout(10000);
      const search = origin + "/" + (await slug("clerk:" + guest)) + "/search";
      const destination =
        origin + "/" + (await slug("clerk:" + owner)) + "/findings";
      const attempts: boolean[] = [];
      await page.route("**/api/findings/team/invites/accept", async (route) => {
        attempts.push(route.request().postDataJSON().token === token);
        if (attempts.length > 1) return route.fallback();
        await held;
        await route.fulfill({
          status: 503,
          json: { error: "Service temporarily unavailable. Try again." },
        });
      });
      await page.goto(origin + "/?findingInvite=" + token + "#findings");
      await page.locator('[data-inbox-ready="true"]').waitFor();
      const pending = page
        .getByRole("status")
        .filter({ hasText: "Joining the findings queue" });
      await pending.waitFor();
      const heading = page.getByRole("heading", {
        name: "Findings",
        exact: true,
      });
      const position = await heading.boundingBox();
      release();
      const retry = page
        .getByRole("alert")
        .getByRole("button", { name: "Try again" });
      await retry.waitFor();
      assert(new URL(page.url()).searchParams.get("findingInvite") === token);
      assert.deepEqual(await heading.boundingBox(), position);
      if (openSearch) {
        await page.keyboard.press("/");
        await page.waitForURL(search);
        assert(!new URL(page.url()).searchParams.has("findingInvite"));
      }
      await retry.click();
      await page.getByText("You joined the finding queue.").waitFor();
      assert.deepEqual(attempts, [true, true]);
      assert(!new URL(page.url()).searchParams.has("findingInvite"));
      await page.waitForURL(openSearch ? search : destination);
      assert.equal(page.url(), openSearch ? search : destination);
    } finally {
      release();
      await page.unrouteAll({ behavior: "wait" });
      await context.close();
    }
  }
} finally {
  await browser.close();
  await app.close();
}
