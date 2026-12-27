import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
const user = `user_directory_browser_${randomUUID().replaceAll("-", "")}`;
process.env.CLERK_SECRET_KEY = "sk_test_offline_fixture";
const { nativeIdentityFixture } = await import("./enterprise-identity.ts");
const native = nativeIdentityFixture(user);
const { enterpriseFixture } = await import("./enterprise-fixture.ts");
const { enterpriseBrowser } = await import("./enterprise-browser.ts");
const f = await enterpriseFixture("directory-browser");
const owner = (await f.call(user, "/workspaces", "POST", { name: "Acme" })).data
  .owner;
native.state.connectionOwner = owner;
await f.pool.query(
  "INSERT INTO lux_workspace_sso(owner,organization_id,connection_id,revision) VALUES($1,'org_fixture','ent_fixture',$2)",
  [owner, randomUUID()],
);
await f.pool.query(
  "UPDATE lux_workspace_sso SET required_since=now()-interval '1 minute' WHERE owner=$1",
  [owner],
);
native.state.sessionCreated = Date.now();
const app = await enterpriseBrowser(f, "directory");
try {
  for (const width of [1440, 390])
    for (const theme of ["light", "dark"] as const) {
      const { page, context } = await app.page(
        user,
        owner,
        width,
        theme,
        "sess_fixture",
      );
      await page.route(
        "**/api/workspace/directory",
        (route) =>
          route.fulfill({
            status: 503,
            json: { error: "Temporarily unavailable." },
          }),
        { times: 1 },
      );
      await app.openSettings(page, width, "Sign-in and security");
      await page
        .getByRole("heading", { name: "Company sign-in", exact: true })
        .waitFor();
      await page.getByText("Directory provisioning", { exact: true }).click();
      const directory = page.locator(".workspace-directory");
      await directory.getByText("Temporarily unavailable.").waitFor();
      assert.equal(
        await directory.getByText("Loading directory settings…").count(),
        0,
      );
      await directory.getByRole("button", { name: "Try again" }).click();
      await page
        .getByRole("button", { name: "Enable directory sync", exact: true })
        .click();
      await page
        .getByText("Your company directory manages membership.", {
          exact: true,
        })
        .waitFor();
      await page
        .getByRole("button", { name: "Import directory members", exact: true })
        .click();
      await page.getByText("Imported 1 member.", { exact: true }).waitFor();
      await page
        .getByText("Directory provisioning", { exact: true })
        .scrollIntoViewIfNeeded();
      assert.deepEqual(
        (await app.audit(page, `${width}-${theme}`)).findings,
        [],
      );
      await context.close();
      await f.pool.query(
        "UPDATE lux_workspace_directory SET enabled=false,revision=$2 WHERE owner=$1",
        [owner, randomUUID()],
      );
    }
} finally {
  await app.close();
  await f.close();
  native.close();
}
