// A slow acceptance must identify the queue action. A temporary failure
// keeps the original invitation available for a retry without a reload.
import "./clerk-accounts.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { enterpriseBrowser } from "./enterprise-browser.ts";
import { enterpriseFixture } from "./enterprise-fixture.ts";

const f = await enterpriseFixture("queue-invitation");
const app = await enterpriseBrowser(f, "queue-invitation");
try {
  const admin = "user_admin_" + randomUUID();
  const company = (
    await f.call(admin, "/workspaces", "POST", { name: "Northwind" })
  ).data.owner;
  for (const [width, openAgents] of [
    [390, false],
    [1440, false],
    [1440, true],
  ] as const) {
    const guest = "user_guest_" + randomUUID();
    const email = guest + "@example.test";
    const membership = await f.call(
      admin,
      "/workspace/invitations",
      "POST",
      { email, role: "viewer" },
      company,
    );
    assert.equal(
      (
        await f.call(guest, "/workspace/invitations/accept", "POST", {
          token: membership.data.token,
        })
      ).status,
      200,
    );
    const invitation = await f.call(
      admin,
      "/findings/team/invites",
      "POST",
      { email, role: "member" },
      "",
    );
    assert.equal(invitation.status, 201);
    const token = new URL(invitation.data.inviteUrl).searchParams.get("token")!;
    const { page, context } = await app.page(guest, company, width, "light");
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
        new URL("/?findingInvite=" + token + "#findings", page.url()).href,
      );
      if (openAgents) {
        await page
          .getByRole("status")
          .filter({ hasText: "Joining the findings queue" })
          .waitFor();
        await page.getByRole("link", { name: "Agents", exact: true }).click();
        await page.waitForURL("**/#agents");
        release();
      }
      assert.equal((await joined).status(), 200);
      await page.getByText("You joined the finding queue.").waitFor();
      if (queue) assert.equal((await queue).status(), 200);
      else assert.equal(new URL(page.url()).hash, "#agents");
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
    const owner = "user_owner_" + randomUUID().slice(0, 8);
    const guest = "user_guest_" + randomUUID().slice(0, 8);
    const invitation = await f.call(
      owner,
      "/findings/team/invites",
      "POST",
      { email: guest + "@example.test", role: "member" },
      "",
    );
    assert.equal(invitation.status, 201);
    const token = new URL(invitation.data.inviteUrl).searchParams.get("token")!;
    const { page, context } = await app.page(guest, "", width, "light");
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      page.setDefaultTimeout(10000);
      const origin = new URL(page.url()).origin;
      await page.goto("about:blank");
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
        await page.waitForURL("**/search");
        assert(!new URL(page.url()).searchParams.has("findingInvite"));
      }
      await retry.click();
      await page.getByText("You joined the finding queue.").waitFor();
      assert.deepEqual(attempts, [true, true]);
      assert(!new URL(page.url()).searchParams.has("findingInvite"));
      if (openSearch) assert.equal(new URL(page.url()).pathname, "/search");
      else
        assert(
          decodeURIComponent(page.url()).includes(
            "workspaceOwner=clerk:" + owner,
          ),
        );
    } finally {
      release();
      await page.unrouteAll({ behavior: "wait" });
      await context.close();
    }
  }
} finally {
  await app.close();
  await f.close();
}
