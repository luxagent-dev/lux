// A partial send must not discard unsent people or resend to anyone.
// Canceling a queue invitation must remove only its own copyable link.
import "./clerk-accounts.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { enterpriseBrowser } from "./enterprise-browser.ts";
import { enterpriseFixture } from "./enterprise-fixture.ts";
import { pickInFindingsMenu } from "./findings-page.ts";

const f = await enterpriseFixture("invitation-dialogs");
const app = await enterpriseBrowser(f, "invitation-dialogs");
try {
  for (const width of [390, 1440]) {
    const owner = "user_owner_" + randomUUID().slice(0, 8);
    const workspace = (
      await f.call(owner, "/workspaces", "POST", { name: "Harbor" })
    ).data.owner;
    const details = await f.call(
      owner,
      "/workspace",
      "GET",
      undefined,
      workspace,
    );
    const { page, context } = await app.page(owner, workspace, width, "light");
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      page.setDefaultTimeout(10000);
      const button = (name: string) =>
        page.getByRole("button", { name, exact: true });
      const attempts: { email: string; role: string }[] = [];
      await page.route("**/api/workspace", (route) =>
        route.fulfill({ json: { ...details.data, emailsInvitations: true } }),
      );
      await page.route("**/api/workspace/invitations", (route) => {
        attempts.push(route.request().postDataJSON());
        return attempts.length === 2
          ? route.fulfill({ status: 503, json: { error: "Try again later." } })
          : route.fulfill({
              status: 201,
              json: { inviteUrl: "https://example.test/invite", emailed: true },
            });
      });
      await page.goto(new URL("/#workspace/members", page.url()).href);
      await button("Invite people").click();
      const email = page.getByLabel("Email 1", { exact: true });
      await email.fill("may@example.test");
      await button("Add another").click();
      await page
        .getByLabel("Email 2", { exact: true })
        .fill("ash@example.test");
      await page.getByLabel("Role for email 2").click();
      await page.getByRole("option", { name: /Viewer/ }).click();
      await button("Send 2 invitations").click();
      await button("Copy link for may@example.test").waitFor();
      await page.getByText("Try again later.").waitFor();
      assert.equal(await email.inputValue(), "ash@example.test");
      await button("Send invitation").click();
      await button("Copy link for ash@example.test").waitFor();
      await button("Copy link for may@example.test").waitFor();
      assert.deepEqual(attempts, [
        { email: "may@example.test", role: "operator" },
        { email: "ash@example.test", role: "viewer" },
        { email: "ash@example.test", role: "viewer" },
      ]);
      await button("Done").click();
      // Company membership uses Members. Queue invitations belong to the
      // personal queue, so return to it before opening Queue settings.
      const origin = new URL(page.url()).origin;
      await context.clearCookies();
      await page.goto("about:blank");
      await page.goto(origin + "/#findings");
      await page.locator('[data-inbox-ready="true"]').waitFor();
      await pickInFindingsMenu(page, "Queue settings");
      const field = page.getByLabel("Email address", { exact: true });
      const link = page.getByLabel("Invitation link", { exact: true });
      for (const address of ["may@example.test", "ash@example.test"]) {
        await field.fill(address);
        await button("Create invitation").click();
        await button("Cancel invitation for " + address).waitFor();
      }
      const latest = await link.inputValue();
      await button("Cancel invitation for may@example.test").click();
      await page
        .getByText("may@example.test", { exact: true })
        .waitFor({ state: "detached" });
      assert.equal(await link.inputValue(), latest);
      await button("Cancel invitation for ash@example.test").click();
      await page
        .getByText("ash@example.test", { exact: true })
        .waitFor({ state: "detached" });
      assert.equal(await link.count(), 0);
      assert.equal(await button("Copy link").count(), 0);

      // A first load that predates a new link must not erase it when it arrives.
      await button("Done").click();
      await page.route(
        "**/api/findings/team?*",
        async (route) => {
          await held;
          await route.fulfill({
            json: {
              members: [
                {
                  userId: "first",
                  email: "first@example.test",
                  role: "member",
                },
              ],
              invitations: [],
            },
          });
        },
        { times: 1 },
      );
      await pickInFindingsMenu(page, "Queue settings");
      await field.fill("lee@example.test");
      await button("Create invitation").click();
      await button("Cancel invitation for lee@example.test").waitFor();
      const created = await link.inputValue();
      release();
      await page.getByText("first@example.test").waitFor();
      assert(
        await link.isVisible(),
        "Late first load removed the invitation link",
      );
      assert((await link.inputValue()) === created);
      assert(await button("Copy link").isEnabled());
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
