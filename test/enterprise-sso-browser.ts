import { releaseCases } from "../scripts/test-cases.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
const user = `user_sso_browser_${randomUUID().replaceAll("-", "")}`;
process.env.CLERK_SECRET_KEY = "sk_test_offline_fixture";
const { nativeIdentityFixture } = await import("./enterprise-identity.ts");
const native = nativeIdentityFixture(user);
const { enterpriseFixture } = await import("./enterprise-fixture.ts");
const { enterpriseBrowser } = await import("./enterprise-browser.ts");
const f = await enterpriseFixture("sso-browser");
const owner = (await f.call(user, "/workspaces", "POST", { name: "Acme" })).data
  .owner;
native.state.connectionOwner = owner;
await f.pool.query(
  "INSERT INTO lux_workspace_sso(owner,organization_id,connection_id,revision) VALUES($1,'org_fixture','ent_fixture',$2)",
  [owner, randomUUID()],
);
const app = await enterpriseBrowser(f, "sso");
try {
  for (const [width, theme] of releaseCases([1440, 390], [
    "light",
    "dark",
  ] as const)) {
    const { page, context } = await app.page(
      user,
      owner,
      width,
      theme,
      "sess_fixture",
    );
    // Settings open on General, which reads the workspace too. Let it finish, so
    // the failed read below is the one for this page.
    await app.openSettings(page, width, "General");
    await page.locator(".workspace-rename input:enabled").waitFor();
    await page.route(
      "**/api/workspace/sso",
      (route) =>
        route.fulfill({
          status: 503,
          json: { error: "Temporarily unavailable." },
        }),
      { times: 1 },
    );
    await page.route(
      "**/api/workspace",
      (route) =>
        route.fulfill({
          status: 503,
          json: { error: "Workspace unavailable." },
        }),
      { times: 1 },
    );
    await app.openSettings(page, width, "Sign-in and security");
    await page.getByText("Workspace unavailable.").waitFor();
    await page.getByRole("button", { name: "Try again" }).click();
    const signIn = page.getByRole("region", { name: "Company sign-in" });
    await signIn.getByText("Temporarily unavailable.").waitFor();
    assert.equal(await signIn.getByText("Loading company sign-in…").count(), 0);
    await signIn.getByRole("button", { name: "Try again" }).click();
    await page
      .getByRole("heading", { name: "Company sign-in", exact: true })
      .waitFor();
    await page
      .getByRole("button", { name: "Require company SSO", exact: true })
      .click();
    await page
      .getByRole("alertdialog")
      .getByRole("button", { name: "Confirm change", exact: true })
      .click();
    await page.getByText("Company SSO is required.", { exact: true }).waitFor();
    native.state.sessionCreated = Date.now();
    await app.openSettings(page, width, "General");
    await app.openSettings(page, width, "Sign-in and security");
    await page
      .getByRole("button", { name: "Revoke workspace sessions", exact: true })
      .click();
    await page
      .getByRole("alertdialog")
      .getByRole("button", { name: "Revoke sessions", exact: true })
      .click();
    await page
      .getByText("Sign out and sign in again to continue.", { exact: true })
      .waitFor();
    assert.deepEqual((await app.audit(page, `${width}-${theme}`)).findings, []);
    await context.close();
    await f.pool.query(
      "UPDATE lux_workspace_sso SET required_since=NULL,revision=$2 WHERE owner=$1",
      [owner, randomUUID()],
    );
  }
} finally {
  await app.close();
  await f.close();
  native.close();
}
