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
