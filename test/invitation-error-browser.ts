// The invitation error must fit the space above the fields even at 320px,
// without moving the form or printing the invited address a second time.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { chromium } from "playwright";
import { digest } from "../src/secrets.ts";
import { createHostedHTTPFixture } from "./hosted-http-fixture.ts";

const app = await createHostedHTTPFixture({
  LUX_IDENTITY: "local",
  LUX_OWNER_EMAIL: "owner@example.test",
  LUX_OWNER_PASSWORD: randomBytes(24).toString("hex"),
});
try {
  const workspace = "workspace:" + randomUUID();
  const invitation = randomBytes(32).toString("base64url");
  const email = "seaside-customer-support-team@example.test";
  await app.pool.query(
    "INSERT INTO lux_workspaces(owner,name,owner_actor) VALUES($1,'Harbor team','local:owner')",
    [workspace],
  );
  await app.pool.query(
    "INSERT INTO lux_workspace_members(id,owner,actor,email,role) VALUES($1,$2,'local:owner','owner@example.test','admin')",
    [randomUUID(), workspace],
  );
  await app.pool.query(
    "INSERT INTO lux_workspace_invitations(id,owner,email,token_hash,created_by,expires_at,role) VALUES($1,$2,$3,$4,'local:owner',now()+interval '1 day','operator')",
    [randomUUID(), workspace, email, digest(invitation)],
  );
  await app.pool.query(
    "INSERT INTO lux_local_people(id,email,password_hash,sign_in_revision) VALUES($1,$2,NULL,$3)",
    [randomUUID(), email, randomUUID()],
  );
  const browser = await chromium.launch();
  try {
    const destination = encodeURIComponent("/?workspaceInvite=" + invitation);
    for (const width of [320, 390, 1440]) {
      const page = await browser.newPage({ viewport: { width, height: 844 } });
      await page.goto(app.origin + "/sign-up?redirect_url=" + destination);
      await page
        .getByLabel("Password", { exact: true })
        .fill(randomBytes(18).toString("hex"));
      await page.evaluate(() => document.fonts.ready);
      const field = page.getByLabel("Email", { exact: true });
      const top = async () =>
        field.evaluate((el) => el.getBoundingClientRect().top + scrollY);
      const before = await top();
      await page.getByRole("button", { name: "Create account" }).click();
      const alert = page.locator("#local-auth-error");
      await alert.waitFor();
      const message = await alert.innerText();
      assert.match(message, /This email has an account/);
      assert(!message.includes(email));
      assert.equal(await top(), before, `The form moved at ${width}px`);
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth),
        width,
      );
      await page.close();
    }
  } finally {
    await browser.close();
  }
} finally {
  await app.close();
}
