// The invitation error must fit the space above the fields even at 320px,
// without moving the form or printing the invited address a second time.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { chromium, type Locator } from "playwright";
import { digest } from "../src/secrets.ts";
import { createHostedHTTPFixture } from "./hosted-http-fixture.ts";

const app = await createHostedHTTPFixture({
  LUX_RUNTIME: "local",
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
    // A new address can sign up and reach the join screen.
    const name = "Northwind" + "W".repeat(82);
    await app.pool.query("UPDATE lux_workspaces SET name=$1 WHERE owner=$2", [
      name,
      workspace,
    ]);
    await app.pool.query(
      "UPDATE lux_workspace_invitations SET email='new@example.test' WHERE owner=$1",
      [workspace],
    );
    const page = await browser.newPage({ reducedMotion: "reduce" });
    await page.goto(app.origin + "/sign-up?redirect_url=" + destination);
    const password = randomBytes(18).toString("hex");
    await page.getByLabel("Password", { exact: true }).fill(password);
    const preview = "**/api/workspace/invitations/preview";
    await page.route(preview, (route) =>
      route.fulfill({ status: 503, json: { error: email } }),
    );
    await page.getByRole("button", { name: "Create account" }).click();
    const retry = page.getByRole("button", { name: "Try again" });
    await retry.waitFor();
    assert(!(await page.locator("main").innerText()).includes(email));
    await page.unroute(preview);
    const title = page.locator("main h1");
    const centered = () =>
      title.evaluate((el) => {
        const { left, right } = el.getBoundingClientRect();
        return Math.abs(left + right - innerWidth) < 1;
      });
    assert(await centered());
    const accept = "**/api/workspace/invitations/accept";
    const checkProgress = async (
      button: Locator,
      progress: string,
      url: string,
    ) => {
      let release!: () => void;
      let held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let requests = 0;
      await page.route(url, async (route) => {
        requests++;
        await held;
        if (url === preview) {
          // An unexpected reply must not put server data on the error screen.
          await route.fulfill({
            json: { status: "unknown", workspaceName: email },
          });
        } else {
          await route.fulfill({
            status: 503,
            json: { error: "Please try again." },
          });
        }
      });
      await button.focus();
      const focused = () =>
        button.evaluate((el) => el === document.activeElement);
      for (const width of [320, 390, 1440]) {
        await page.setViewportSize({ width, height: 844 });
        await page.evaluate(() => document.fonts.ready.then(() => true));
        // Read the width after the current phone or desktop padding settles.
        const pageWidth = await page.waitForFunction(() => {
          const main = document.querySelector("main");
          if (
            !main ||
            main.getAnimations().some((move) => move.playState !== "finished")
          )
            return false;
          return document.documentElement.scrollWidth;
        });
        assert.equal(await pageWidth.jsonValue(), width);
        const before = await button.boundingBox();
        assert(before && before.x >= 0 && before.x + before.width <= width);
        assert(await focused());
        const busy = page.getByRole("button", { name: progress, exact: true });
        try {
          await page.keyboard.press("Enter");
          await busy.waitFor();
          if (url === accept) {
            await page
              .getByRole("status")
              .filter({ hasText: progress })
              .waitFor({ state: "attached" });
          }
          assert(await busy.isDisabled());
          assert.deepEqual(await busy.boundingBox(), before);
          await page.keyboard.press("Enter");
        } finally {
          release();
        }
        await button.waitFor();
        assert(await focused());
        if (url === preview)
          assert(!(await page.locator("main").innerText()).includes(email));
        held = new Promise<void>((resolve) => {
          release = resolve;
        });
      }
      assert.equal(requests, 3);
      await page.unroute(url);
    };
    await checkProgress(retry, "Checking…", preview);
    await page.keyboard.press("Enter");
    const join = page.getByRole("button", {
      name: "Join " + name,
      exact: true,
    });
    await join.waitFor();
    assert(await centered());
    assert.match(await join.innerText(), /^Join/);
    await checkProgress(join, "Joining…", accept);
    await page.route(preview, (route) =>
      route.fulfill({
        json: {
          status: "joined",
          workspaceName: name,
          email: "new@example.test",
          emailMatches: true,
          invitedBy: null,
          role: "operator",
        },
      }),
    );
    await page.reload();
    const open = page.getByRole("button", {
      name: "Open " + name,
      exact: true,
    });
    await open.waitFor();
    await checkProgress(open, "Opening…", accept);
    await page.unroute(preview);
    for (const token of [
      invitation.slice(0, -1),
      randomBytes(32).toString("base64url"),
    ]) {
      await page.goto(app.origin + "/?workspaceInvite=" + token);
      await page.getByText("This invitation isn’t available").waitFor();
      assert.equal(await retry.count(), 0);
      assert(await centered());
    }
    // Expire the session after the dashboard loads but before the preview.
    await page.route(preview, async (route) => {
      await page.context().clearCookies();
      await route.fulfill({
        status: 401,
        json: { error: "Sign in to continue." },
      });
    });
    await page.goto(app.origin + "/?workspaceInvite=" + invitation);
    await page.getByText("Your session ended").waitFor();
    const back = new URL(
      new URL(page.url()).searchParams.get("redirect_url")!,
      app.origin,
    );
    assert.equal(
      back.origin + back.pathname + back.search,
      app.origin + decodeURIComponent(destination),
    );
    await page.unroute(preview);
    await page.getByLabel("Email", { exact: true }).fill("new@example.test");
    await page.getByLabel("Password", { exact: true }).fill(password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await join.waitFor();
    await page.close();
  } finally {
    await browser.close();
  }
} finally {
  await app.close();
}
