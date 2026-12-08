// Failures: cross-workspace access, duplicate tickets after concurrent clicks
// or lost responses, unverified reports exported as confirmed, permission drift
// between REST/MCP, and browser failures that lose the retry action.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { chromium } from "playwright";
import { findingFeatureFixture } from "./finding-feature-fixture.ts";
import { callCustomerTool } from "../src/customer-mcp.ts";
import { hostedAPI } from "../src/hosted-api.ts";
import { database } from "../src/postgres.ts";
import { installLinearFixture } from "./linear-fixture.ts";

const app = await findingFeatureFixture();
const linear = await installLinearFixture(app);
process.env.DATABASE_URL = app.databaseUrl;
const mcpPool = database();
const output = "test-results/finding-linear";
await mkdir(output, { recursive: true });
const api = (method: string, path: string, body?: unknown, token = "write") =>
  fetch(app.origin + "/api/v1" + path, {
    method,
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
try {
  const base = app.findings[0]!;
  assert.equal(
    (await api("GET", `/findings/${base.id}/linear`, undefined, "other"))
      .status,
    404,
  );
  assert.equal(
    (
      await api(
        "POST",
        `/findings/${base.id}/linear`,
        { teamId: linear.team.id },
        "read",
      )
    ).status,
    403,
  );
  await app.store.update("finding", base.id, { status: "suspected" });
  const created = await Promise.all(
    [1, 2].map(() =>
      api("POST", `/findings/${base.id}/linear`, { teamId: linear.team.id }),
    ),
  );
  assert(created.some((r) => r.ok));
  const linked = await (await api("GET", `/findings/${base.id}/linear`)).json();
  assert(linked.identifier);
  assert.equal(linear.created.length, 1);
  assert(linear.created[0]!.description.includes("Not independently verified"));
  assert.equal(
    (
      await api("POST", `/findings/${base.id}/linear`, {
        teamId: linear.team.id,
      })
    ).status,
    201,
  );
  assert.equal(linear.created.length, 1);
  assert.equal(
    (
      await api(
        "PUT",
        `/projects/${app.project.id}/linear`,
        { teamId: linear.team.id },
        "read",
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await api("PUT", `/projects/${app.project.id}/linear`, {
        teamId: linear.team.id,
      })
    ).status,
    200,
  );
  await app.pool.query(
    "INSERT INTO lux_finding_team_members(owner,user_id,email,role) VALUES($1,'user_other','member@example.test','member')",
    [app.owner],
  );
  const teams = await (
    await api("GET", `/findings/${base.id}/linear/teams`, undefined, "other")
  ).json();
  assert.deepEqual(
    teams.map((team: { id: string }) => team.id),
    [linear.team.id],
  );
  const matches = await (
    await api(
      "POST",
      `/findings/${base.id}/linear/search`,
      { query: "checkout" },
      "other",
    )
  ).json();
  assert(
    !matches.some(
      (issue: { id: string }) => issue.id === linear.privateIssue.id,
    ),
  );
  assert.equal(
    (
      await api(
        "POST",
        `/findings/${app.findings[1]!.id}/linear`,
        { teamId: linear.otherTeam.id },
        "other",
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await api(
        "POST",
        `/findings/${app.findings[1]!.id}/linear`,
        { issueId: linear.privateIssue.id },
        "other",
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await api(
        "PUT",
        `/projects/${app.project.id}/linear`,
        { teamId: linear.otherTeam.id },
        "other",
      )
    ).status,
    404,
  );
  const mcpLinked = await callCustomerTool(
    "lux_post_findings_by_id_linear",
    { id: base.id, body: {}, idempotencyKey: "fixture_linear_request_123" },
    { id: "fixture", owner: app.owner, scopes: ["read", "write"] },
    undefined,
    hostedAPI,
  );
  assert.equal(mcpLinked.isError, false);
  assert.equal(linear.created.length, 1);
  const second = app.findings[1]!;
  linear.loseNextResponse();
  assert.equal(
    (
      await api("POST", `/findings/${second.id}/linear`, {
        teamId: linear.team.id,
      })
    ).status,
    409,
  );
  assert.equal(
    (
      await api("POST", `/findings/${second.id}/linear`, {
        teamId: linear.team.id,
      })
    ).status,
    201,
  );
  assert.equal(linear.created.length, 2);
  const retryFinding = {
    ...base,
    id: randomUUID(),
    title: "Payment failure",
    fingerprint: "retry-finding",
  };
  await app.pool.query(
    "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'finding',$2,$3)",
    [app.owner, retryFinding.id, retryFinding],
  );
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({
      viewport: { width: 1440, height: 960 },
    });
    // Exercise the visible failure and explicit retry through the real UI/API.
    await page.goto(app.origin + `/#finding/${retryFinding.id}`);
    await page.locator("[data-linear-ready]").waitFor();
    app.failNext("/linear");
    await page
      .getByRole("button", { name: "Create Linear issue", exact: true })
      .click();
    await page
      .getByRole("alert")
      .filter({ hasText: "Temporarily unavailable" })
      .waitFor();
    await page
      .getByRole("button", { name: "Create Linear issue", exact: true })
      .click();
    await page
      .getByRole("link", { name: "Open ENG-126", exact: true })
      .waitFor();
    assert.equal(linear.created.length, 3);
    // The menu beside the issue action opens the dialog on linking.
    const linkFinding = {
      ...base,
      id: randomUUID(),
      title: "Address is lost at checkout",
      fingerprint: "link-from-menu",
    };
    await app.pool.query(
      "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'finding',$2,$3)",
      [app.owner, linkFinding.id, linkFinding],
    );
    await page.goto(app.origin + `/#finding/${linkFinding.id}`);
    await page.locator("[data-linear-ready]").waitFor();
    const options = page.getByRole("button", {
      name: "More Linear actions",
      exact: true,
    });
    await options.hover();
    const help = page.getByRole("tooltip", {
      name: "More Linear actions",
      exact: true,
    });
    await help.waitFor();
    // The report card clips its own content, so the help renders outside it.
    assert.equal(
      await help.evaluate((element) => element.parentElement === document.body),
      true,
    );
    const helpBox = (await help.boundingBox())!;
    assert(
      helpBox.y >= 0 && helpBox.x >= 0 && helpBox.x + helpBox.width <= 1440,
    );
    await options.click();
    await help.waitFor({ state: "hidden" });
    await page
      .getByRole("menuitem", { name: "Link an existing issue", exact: true })
      .click();
    await page
      .getByRole("dialog")
      .getByRole("button", { name: "Search", exact: true })
      .click();
    await page
      .getByRole("listitem")
      .filter({ hasText: linear.existing.identifier })
      .getByRole("button", { name: "Link issue", exact: true })
      .click();
    await page
      .getByRole("link", { name: "Open ENG-81", exact: true })
      .waitFor();
    assert.equal(
      await page
        .getByRole("button", { name: "More Linear actions", exact: true })
        .count(),
      0,
    );
    assert.equal(linear.created.length, 3);
    // Without a connection the action names the first step, not an issue.
    const connection = await app.pool.query(
      "DELETE FROM lux_linear_connections WHERE owner=$1 RETURNING *",
      [app.owner],
    );
    assert.equal(connection.rows.length, 1);
    try {
      const unconnected = {
        ...base,
        id: randomUUID(),
        title: "Coupon is applied twice",
        fingerprint: "linear-not-connected",
      };
      await app.pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'finding',$2,$3)",
        [app.owner, unconnected.id, unconnected],
      );
      await page.goto(app.origin + `/#finding/${unconnected.id}`);
      await page.locator("[data-linear-ready]").waitFor();
      const connect = page.getByRole("button", {
        name: "Connect Linear",
        exact: true,
      });
      await connect.waitFor();
      for (const name of ["Create Linear issue", "More Linear actions"])
        assert.equal(
          await page.getByRole("button", { name, exact: true }).count(),
          0,
          `${name} must wait for a Linear connection.`,
        );
      await connect.click();
      const dialog = page.getByRole("dialog", { name: "Connect Linear" });
      await dialog
        .getByRole("button", { name: "Continue to Linear", exact: true })
        .waitFor();
      assert.equal(await dialog.getByRole("combobox").count(), 0);
      await page.screenshot({ path: `${output}/not-connected.png` });
      await page.keyboard.press("Escape");
      assert.equal(linear.created.length, 3);
    } finally {
      await app.pool.query(
        "INSERT INTO lux_linear_connections SELECT * FROM json_populate_record(null::lux_linear_connections, $1)",
        [JSON.stringify(connection.rows[0])],
      );
    }
    await page.close();
  } finally {
    await browser.close();
  }
  const memberFinding = {
    ...base,
    id: randomUUID(),
    fingerprint: "shared-team-creation",
  };
  await app.pool.query(
    "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'finding',$2,$3)",
    [app.owner, memberFinding.id, memberFinding],
  );
  assert.equal(
    (await api("POST", `/findings/${memberFinding.id}/linear`, {}, "other"))
      .status,
    201,
  );
  assert.equal(linear.created.length, 4);
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify(
      {
        passed: true,
        checks: [
          "workspace and read-only denial",
          "shared members limited to the configured Linear team",
          "unverified reports",
          "concurrent creation",
          "lost-response reconciliation",
          "REST/MCP parity",
          "browser error and explicit retry",
          "linking from the menu beside the issue action",
          "no issue action before Linear is connected",
        ],
      },
      null,
      2,
    ),
  );
} finally {
  linear.restore();
  await mcpPool.end();
  await app.close();
}
