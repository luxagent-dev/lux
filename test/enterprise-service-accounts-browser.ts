import { releaseCases } from "../scripts/test-cases.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { enterpriseFixture } from "./enterprise-fixture.ts";
import { connectorAPI } from "../src/connector-api.ts";
import { WORKER_PROTOCOL } from "../src/worker-protocol.ts";
import { enterpriseBrowser } from "./enterprise-browser.ts";

const f = await enterpriseFixture("service-accounts-browser");
const user = `user_service_${randomUUID().replaceAll("-", "")}`;
const workspace = (await f.call(user, "/workspaces", "POST", { name: "Acme" }))
  .data.owner;
const app = await enterpriseBrowser(f, "service-accounts");
try {
  for (const [width, theme] of releaseCases([1440, 390], [
    "light",
    "dark",
  ] as const)) {
    const { page, context } = await app.page(user, workspace, width, theme);
    await page.route(
      "**/api/workspace/service-accounts",
      (route) =>
        route.fulfill({
          status: 503,
          json: { error: "Temporarily unavailable." },
        }),
      { times: 1 },
    );
    await app.openSettings(page, width, "Service accounts");
    await page.getByText("Temporarily unavailable.").waitFor();

    await page.getByRole("button", { name: "Try again" }).click();
    await page
      .getByText("Temporarily unavailable.")
      .waitFor({ state: "detached" });
    await page
      .getByRole("button", { name: "New service account", exact: true })
      .click();
    await page
      .getByLabel("Service account name", { exact: true })
      .fill(`Build checks ${width} ${theme}`);
    await page
      .getByRole("button", { name: "Save service account", exact: true })
      .click();
    const row = page
      .locator("li")
      .filter({ hasText: `Build checks ${width} ${theme}` });
    await row.getByRole("button", { name: "Tokens", exact: true }).click();
    await page.getByRole("button", { name: "New token", exact: true }).click();
    await page.getByLabel("Token name", { exact: true }).fill("CI reader");
    await page
      .getByRole("button", { name: "Create token", exact: true })
      .click();
    await page
      .getByRole("heading", { name: "CI reader is ready", exact: true })
      .waitFor();
    await page.getByRole("button", { name: "Done", exact: true }).click();
    await page
      .getByRole("button", { name: "Tokens", exact: true })
      .last()
      .click();
    await page.getByRole("button", { name: "Rotate", exact: true }).click();
    await page
      .getByRole("button", { name: "Create token", exact: true })
      .click();
    await page
      .getByRole("heading", { name: "CI reader is ready", exact: true })
      .waitFor();
    await page.getByRole("button", { name: "Done", exact: true }).click();
    await page
      .getByRole("heading", { name: "Service accounts", exact: true })
      .waitFor();
    const report = await app.audit(page, `${width}-${theme}`);
    assert.deepEqual(report.findings, []);
    await context.close();
  }
  // Someone who created tokens leaves, or stops being an administrator.
  for (const [width, theme] of releaseCases([1440, 390], [
    "light",
    "dark",
  ] as const)) {
    const company = (
      await f.call(user, "/workspaces", "POST", { name: "Northstar" })
    ).data.owner;
    const join = async (
      name: string,
      role: "admin" | "operator",
      pipeline?: string,
    ) => {
      const person = `user_${name}_${randomUUID().slice(0, 8)}`;
      const invited = await f.call(
        user,
        "/workspace/invitations",
        "POST",
        {
          email: `${person}@example.test`,
          role,
        },
        company,
      );
      assert.equal(
        (
          await f.call(person, "/workspace/invitations/accept", "POST", {
            token: invited.data.token,
          })
        ).status,
        200,
      );
      const email = `${name}@northstar.dev`;
      await f.pool.query(
        "UPDATE lux_workspace_members SET email=$3 WHERE owner=$1 AND actor=$2",
        [company, `clerk:${person}`, email],
      );
      if (pipeline) {
        const account = await f.call(
          person,
          "/workspace/service-accounts",
          "POST",
          { name: pipeline, role: "admin" },
          company,
        );
        for (const [token, scopes] of [
          ["Deploy", ["admin", "read"]],
          ["Nightly checks", ["read", "run"]],
        ])
          assert.equal(
            (
              await f.call(
                person,
                `/workspace/service-accounts/${account.data.id}/tokens`,
                "POST",
                { name: token, scopes, expiresInDays: 30 },
                company,
              )
            ).status,
            201,
          );
      }
      return { person, email };
    };
    await f.pool.query(
      "UPDATE lux_workspace_members SET email=$2 WHERE owner=$1",
      [company, "priya@northstar.dev"],
    );
    const maya = await join("maya", "admin", "Release pipeline");
    const lucas = await join("lucas", "admin", "Build pipeline");
    const nina = await join("nina", "operator");
    const image = `sha256:${"a".repeat(64)}`;
    const createConnector = (person: string, name: string) =>
      f.call(
        person,
        "/workspace/connectors",
        "POST",
        {
          name,
          origins: ["https://staging.northstar.dev"],
          image,
          capacity: 1,
        },
        company,
      );
    const connector = await createConnector(maya.person, "Office network");
    assert.equal(connector.status, 200);
    const { page, context } = await app.page(user, company, width, theme);
    const shot = async (name: string) => {
      const report = await app.audit(page, `${name}-${width}-${theme}`);
      assert.deepEqual(report.findings, []);
    };
    const dialog = page.getByRole("alertdialog");
    const checkDivider = async () => {
      const line = await dialog
        .locator(".dialog-heading")
        .evaluate((heading) => {
          const footer = heading.nextElementSibling!;
          return footer.classList.contains("dialog-footer")
            ? parseFloat(getComputedStyle(heading).borderBottomWidth) +
                parseFloat(getComputedStyle(footer).borderTopWidth)
            : null;
        });
      assert.equal(line, 1);
    };
    const checkCard = async (list: string) => {
      const edges = await page
        .locator(`${list} .record-row:last-child`)
        .evaluate((row) => {
          const style = getComputedStyle(row);
          return [
            style.borderTop,
            style.borderRight,
            style.borderBottom,
            style.borderLeft,
          ];
        });
      assert.match(edges[0]!, /^1px solid /);
      assert.equal(new Set(edges).size, 1, list);
    };
    await app.openSettings(page, width, "Members");
    const remove = async (email: string) => {
      await page.getByRole("button", { name: `Actions for ${email}` }).click();
      await page
        .getByRole("menuitem", { name: "Remove from workspace" })
        .click();
      await dialog.getByRole("heading", { name: `Remove ${email}?` }).waitFor();
    };
    const warning = dialog.getByText(
      "Lux couldn’t check all tokens and connectors.",
      { exact: true },
    );
    const submit = dialog.getByRole("button", { name: "Remove", exact: true });
    const cancel = async () => {
      await dialog.getByRole("button", { name: "Cancel" }).click();
      await dialog.waitFor({ state: "detached" });
    };
    const unavailable = (list: "service-accounts" | "connectors") =>
      page.route(
        `**/api/workspace/${list}`,
        (route) =>
          route.fulfill({
            status: 503,
            json: { error: "Temporarily unavailable." },
          }),
        { times: 1 },
      );
    const actions = page.getByRole("button", {
      name: `Actions for ${maya.email}`,
    });
    const roleSelect = page.getByRole("combobox", {
      name: `Role for ${maya.email}`,
    });
    const edits: string[] = [];
    page.on("request", (request) => {
      if (
        request.url().includes("/workspace/members/") &&
        ["PATCH", "DELETE"].includes(request.method())
      )
        edits.push(request.method());
    });
    for (const opener of [actions, roleSelect]) {
      for (const dismiss of ["Escape", "Cancel", "Close"]) {
        await opener.press("Enter");
        if (opener === actions) {
          await page.locator('[role="menu"]:focus-within').waitFor();
          await page
            .getByRole("menuitem", { name: "Remove from workspace" })
            .press("Enter");
        } else {
          await page.getByRole("option", { name: "Operator" }).press("Enter");
        }
        await dialog.getByText("Deploy", { exact: true }).waitFor();
        if (dismiss === "Escape") await page.keyboard.press("Escape");
        else
          await dialog
            .getByRole("button", {
              name: dismiss === "Close" ? /^Close / : "Cancel",
            })
            .press("Enter");
        await dialog.waitFor({ state: "detached" });
        await opener.and(page.locator(":focus")).waitFor({ timeout: 2000 });
      }
    }
    await remove(nina.email);
    await dialog.locator("button:enabled").and(submit).waitFor();
    assert.equal(await dialog.getByRole("list").count(), 0);
    await checkDivider();
    await shot("remove-none");
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached" });
    await page
      .getByRole("button", { name: `Actions for ${lucas.email}` })
      .click();
    await page.getByRole("menuitem", { name: "Make owner" }).click();
    await dialog
      .getByRole("heading", { name: `Make ${lucas.email} the owner?` })
      .waitFor();
    await checkDivider();
    await cancel();
    const stopping = dialog.getByRole("region", { name: "Will stop working" });
    const staying = dialog.getByRole("region", { name: "Will keep working" });
    const checkGroups = async (pipeline: string, hasConnector: boolean) => {
      await stopping.getByText("Deploy", { exact: true }).waitFor();
      await stopping.getByText(pipeline).waitFor();
      await staying.getByText("Nightly checks", { exact: true }).waitFor();
      await staying.getByText(pipeline).waitFor();
      assert.equal(await stopping.getByRole("listitem").count(), 1);
      assert.equal(
        await staying.getByRole("listitem").count(),
        hasConnector ? 2 : 1,
      );
      if (hasConnector)
        await staying.getByText("Office network", { exact: true }).waitFor();
    };
    for (const opener of [roleSelect, actions]) {
      const removing = opener === actions;
      const name = removing ? "remove" : "role";
      for (const failed of ["both", "service-accounts", "connectors", "none"]) {
        if (failed === "both" || failed === "service-accounts")
          await unavailable("service-accounts");
        if (failed === "both" || failed === "connectors")
          await unavailable("connectors");
        if (removing) await remove(maya.email);
        else {
          await roleSelect.click();
          await page.getByRole("option", { name: "Operator" }).click();
          await dialog.or(roleSelect.filter({ hasText: "Operator" })).waitFor();
          assert.equal(await dialog.isVisible(), true);
        }
        if (failed !== "none") await warning.waitFor();
        if (failed === "both") {
          assert.equal(await dialog.getByRole("list").count(), 0);
          await shot(name + "-failed");
        } else if (failed === "service-accounts") {
          await staying.getByText("Office network").waitFor();
          assert.equal(await stopping.count(), 0);
          await shot(name + "-connector");
        } else {
          await checkGroups("Release pipeline", failed === "none");
          if (failed === "none") assert.equal(await warning.count(), 0);
          if (removing) await shot(failed === "none" ? "remove" : "failed");
          else if (failed === "connectors") await shot("role-failed-partial");
        }
        await cancel();
        await opener.and(page.locator(":focus")).waitFor({ timeout: 2000 });
        assert.match((await roleSelect.textContent())!, /Administrator/);
        assert.deepEqual(edits, []);
      }
    }

    let release!: () => void;
    const delayed = new Promise<void>((resolve) => {
      release = resolve;
    });
    const requested = page.waitForRequest("**/api/workspace/service-accounts");
    await page.route(
      "**/api/workspace/service-accounts",
      async (route) => {
        const list = await f.call(
          user,
          "/workspace/service-accounts",
          "GET",
          undefined,
          company,
        );
        await delayed;
        await route.fulfill({ status: list.status, json: list.data });
      },
      { times: 1 },
    );
    await remove(maya.email);
    await requested;
    assert.equal(await submit.isDisabled(), true);
    await cancel();
    await remove(lucas.email);
    await checkGroups("Build pipeline", false);
    const late = page.waitForResponse("**/api/workspace/service-accounts");
    release();
    await (await late).finished();
    await checkGroups("Build pipeline", false);
    assert.equal(await dialog.getByText("Release pipeline").count(), 0);
    await cancel();

    await unavailable("service-accounts");
    await unavailable("connectors");
    await remove(maya.email);
    await warning.waitFor();
    assert.equal(await dialog.getByRole("list").count(), 0);
    assert.equal(await submit.isEnabled(), true);
    // Ownership is checked when the administrator confirms.
    const memberId = async (person: string) =>
      (
        await f.call(user, "/workspace", "GET", undefined, company)
      ).data.members.find(
        (m: { actor: string }) => m.actor === `clerk:${person}`,
      ).id as string;
    const transfer = async (from: string, to: string) =>
      assert.equal(
        (
          await f.call(
            from,
            "/workspace/transfer",
            "POST",
            { memberId: await memberId(to) },
            company,
          )
        ).status,
        200,
      );
    const memberPath = `**/api/workspace/members/${await memberId(maya.person)}`;
    await transfer(user, maya.person);
    const denied = page.waitForResponse(memberPath);
    await submit.click();
    assert.equal((await denied).status(), 409);
    assert.deepEqual(edits, ["DELETE"]);
    await transfer(maya.person, user);
    await page.goto(page.url().split("#")[0]!);
    await app.openSettings(page, width, "Members");
    await unavailable("service-accounts");
    await remove(maya.email);
    await warning.waitFor();
    const removed = page.waitForResponse(memberPath);
    await submit.click();
    assert.equal((await removed).status(), 200);
    await page.getByText(maya.email).waitFor({ state: "detached" });
    assert.deepEqual(edits, ["DELETE", "DELETE"]);
    const heartbeat = await connectorAPI(
      new Request("http://localhost/api/connector", {
        method: "POST",
        headers: {
          authorization: `Bearer ${connector.data.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          installationId: randomUUID(),
          leaseId: randomUUID(),
          protocol: WORKER_PROTOCOL,
          image,
          machines: [],
          absent: [],
        }),
      }),
    );
    assert.equal(heartbeat.status, 200);
    assert.equal((await heartbeat.json()).healthy, true);
    // Also cover an older token that was never marked revoked.
    const restored = await f.pool.query(
      "UPDATE lux_customer_tokens SET revoked_at=NULL WHERE owner=$1 AND name='Deploy' AND revoked_at IS NOT NULL",
      [company],
    );
    assert.equal(restored.rowCount, 1);
    const role = page.getByRole("combobox", {
      name: `Role for ${lucas.email}`,
    });
    const choose = async () => {
      await role.click();
      await page.getByRole("option", { name: "Operator" }).click();
      await checkGroups("Build pipeline", false);
    };
    await choose();
    assert.equal(await warning.count(), 0);
    await shot("role");
    await cancel();
    assert.match((await role.textContent())!, /Administrator/);
    await choose();
    await dialog.getByRole("button", { name: "Change role" }).click();
    await dialog.waitFor({ state: "detached" });
    await page.waitForFunction(
      (label) =>
        document
          .querySelector(`[role=combobox][aria-label="${label}"]`)
          ?.textContent?.includes("Operator"),
      `Role for ${lucas.email}`,
    );

    assert.deepEqual(edits, ["DELETE", "DELETE", "PATCH"]);
    await page.goto(page.url().split("#")[0]!);
    await app.openSettings(page, width, "Private connectors");
    await page.getByText(`Token created by ${maya.email}`).waitFor();
    await page.getByText("Connected", { exact: true }).waitFor();
    await checkCard("#connectors-dialog");
    await shot("connector");
    await page.goto(page.url().split("#")[0]!);
    await app.openSettings(page, width, "Service accounts");
    const row = page.locator("li").filter({ hasText: "Release pipeline" });
    await row.getByText("Administrator · 2 tokens to rotate").waitFor();
    await checkCard(".service-account-list");
    await shot("accounts");
    await row.getByRole("button", { name: "Tokens", exact: true }).click();
    const deploy = page.locator(".token-row", { hasText: "Deploy" });
    await deploy.getByText("Stopped · Admin, read").waitFor();
    await deploy
      .getByText(`${maya.email} is no longer an administrator.`)
      .waitFor();
    const checks = page.locator(".token-row", { hasText: "Nightly checks" });
    await checks
      .getByText(`${maya.email} is no longer an administrator.`)
      .waitFor();
    assert.equal(await checks.getByText(/Stopped/).count(), 0);
    await shot("tokens");
    // Rotating makes it the current administrator's token.
    await page
      .locator(".token-row", { hasText: "Nightly checks" })
      .getByRole("button", { name: "Rotate", exact: true })
      .click();
    await page
      .getByRole("button", { name: "Create token", exact: true })
      .click();
    await page.getByRole("button", { name: "Done", exact: true }).click();
    await page
      .getByRole("heading", { name: "Service accounts", exact: true })
      .waitFor();
    await row.getByText("Administrator · 1 token to rotate").waitFor();

    const evan = await join("evan", "admin");
    assert.equal(
      (await createConnector(evan.person, "Lab network")).status,
      200,
    );
    await page.goto(page.url().split("#")[0]!);
    await app.openSettings(page, width, "Members");
    await remove(evan.email);
    await staying.getByText("Lab network").waitFor();
    assert.equal(await stopping.count(), 0);
    await cancel();
    const connectorRole = page.getByRole("combobox", {
      name: `Role for ${evan.email}`,
    });
    const change = async (name: string, confirm = false) => {
      const before = edits.length;
      await connectorRole.click();
      const response = page.waitForResponse(
        (r) =>
          r.request().method() === "PATCH" &&
          r.url().includes("/workspace/members/"),
      );
      await page.getByRole("option", { name }).click();
      await connectorRole.filter({ hasText: name }).or(dialog).waitFor();
      if (confirm) {
        await warning.waitFor();
        assert.equal(edits.length, before);
        await dialog.getByRole("button", { name: "Change role" }).click();
        await connectorRole.filter({ hasText: name }).waitFor();
      }
      assert.equal(await dialog.isVisible(), false);
      assert.equal((await response).status(), 200);
      assert.deepEqual(edits.slice(before), ["PATCH"]);
    };
    for (const failed of ["service-accounts", "connectors", "both"] as const) {
      if (failed !== "connectors") await unavailable("service-accounts");
      if (failed !== "service-accounts") await unavailable("connectors");
      await change("Operator", true);
      await change("Administrator");
    }
    await change("Operator");
    const member = await app.page(nina.person, company, width, theme);
    await app.openSettings(member.page, width, "Members");
    await member.page.getByText(lucas.email).waitFor();
    assert.equal(
      await member.page.getByRole("button", { name: /Actions for/ }).count(),
      0,
    );
    await member.context.close();

    for (const [person, failed] of [
      [evan, "none"],
      [lucas, "connectors"],
      [nina, "both"],
    ] as const) {
      const before = edits.length;
      if (failed === "both") await unavailable("service-accounts");
      if (failed !== "none") await unavailable("connectors");
      await remove(person.email);
      if (failed !== "none") await warning.waitFor();
      else await staying.getByText("Lab network").waitFor();
      assert.equal(edits.length, before);
      await submit.click();
      await page
        .getByText(person.email, { exact: true })
        .waitFor({ state: "detached" });
      assert.deepEqual(edits.slice(before), ["DELETE"]);
    }
    await context.close();
  }
} finally {
  await app.close();
  await f.close();
}
