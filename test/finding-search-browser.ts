// Failures: calendar boundaries/DST, inconsistent counts, sorting after
// pagination, lost URL filters and drift between REST, MCP and browser results.
import {
  openFindingsMenu,
  openFindingsSubmenu,
  pickInFindingsMenu,
} from "./findings-page.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { chromium } from "playwright";
import { findingFeatureFixture } from "./finding-feature-fixture.ts";
import { callCustomerTool } from "../src/customer-mcp.ts";
import { hostedAPI } from "../src/hosted-api.ts";
import { database } from "../src/postgres.ts";

const app = await findingFeatureFixture();
process.env.DATABASE_URL = app.databaseUrl;
const mcpPool = database();
const output = "test-results/finding-search";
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
const search = async (body: unknown) => {
  const response = await api("POST", "/findings/search", body);
  assert.equal(response.status, 200, await response.clone().text());
  return response.json();
};
try {
  const base = app.findings[0]!;
  const samples = [
    ["Before spring calendar day", "2026-03-08T04:59:59.999Z", "low", "low"],
    [
      "Start of spring calendar day",
      "2026-03-08T05:00:00.000Z",
      "high",
      "normal",
    ],
    [
      "End of spring calendar day",
      "2026-03-09T03:59:59.999Z",
      "critical",
      "high",
    ],
    [
      "After spring calendar day",
      "2026-03-09T04:00:00.000Z",
      "medium",
      "urgent",
    ],
  ];
  const records = [];
  for (const [title, createdAt, severity, priority] of samples) {
    const value = {
      ...base,
      id: randomUUID(),
      title,
      createdAt,
      severity,
      priority,
    };
    await app.pool.query(
      "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'finding',$2,$3)",
      [app.owner, value.id, value],
    );
    records.push(value);
  }
  const range = {
    createdPeriod: "custom",
    createdFrom: "2026-03-08",
    createdTo: "2026-03-08",
    timeZone: "America/New_York",
  };
  const day = await search(range);
  assert.equal(day.total, 2);
  assert.deepEqual(
    new Set(day.items.map((f: any) => f.id)),
    new Set([records[1]!.id, records[2]!.id]),
  );
  for (const [sort, expected] of [
    ["newest", records[3]],
    ["oldest", records[0]],
    ["severity", records[2]],
    ["priority", records[3]],
  ] as const) {
    const result = await search({ search: "calendar day", sort, pageSize: 1 });
    assert.equal(result.items[0].id, expected!.id);
    assert.equal(result.total, 4);
  }
  // Search text is literal: % and _ are not SQL wildcards.
  const literal = {
    ...base,
    id: randomUUID(),
    title: "Progress shows 100%_done",
    createdAt: "2026-03-01T12:00:00.000Z",
  };
  await app.pool.query(
    "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'finding',$2,$3)",
    [app.owner, literal.id, literal],
  );
  for (const text of ["%", "_", "100%_done"]) {
    const result = await search({ search: text });
    assert.deepEqual(
      result.items.map((f: any) => f.id),
      [literal.id],
      `search ${text}`,
    );
  }
  for (const text of ["calendar%day", "c_lendar day"])
    assert.equal((await search({ search: text })).total, 0, text);
  await app.pool.query(
    "DELETE FROM lux_records WHERE kind='finding' AND id=$1",
    [literal.id],
  );
  assert.equal(
    (
      await api("POST", "/findings/search", {
        ...range,
        createdFrom: "2026-03-10",
      })
    ).status,
    400,
  );
  assert.equal(
    (await api("POST", "/findings/search", { ...range, timeZone: "bad/zone" }))
      .status,
    400,
  );
  assert.equal(
    (
      await api("POST", "/findings/search", {
        ...range,
        createdFrom: "2026-02-30",
      })
    ).status,
    400,
  );
  assert.equal(
    (await api("POST", "/findings/search", { ...range, timeZone: "+01:00" }))
      .status,
    400,
  );
  const mcpSearch = await callCustomerTool(
    "lux_post_findings_search",
    { body: { ...range, sort: "severity" } },
    { id: "fixture", owner: app.owner, scopes: ["read"] },
    undefined,
    hostedAPI,
  );
  assert.equal(mcpSearch.isError, false);
  const mcpResult = JSON.parse((mcpSearch.content[0] as { text: string }).text);
  assert.equal(mcpResult.result.items[0].id, records[2]!.id);
  // UI journey and recordings run separately so failures retain API evidence.
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({
      viewport: { width: 1440, height: 960 },
    });
    await page.goto(app.origin + "/#findings");
    await page.locator("[data-inbox-ready]").waitFor();
    await openFindingsMenu(page);
    await openFindingsSubmenu(page, /^Sort/);
    await page
      .getByRole("menuitemradio", { name: "Highest severity", exact: true })
      .click();
    await page.waitForURL(/sort=severity/);
    await page.reload();
    await page.locator("[data-inbox-ready]").waitFor();
    assert(page.url().includes("sort=severity"));
    await page
      .locator(".finding-list-row")
      .first()
      .waitFor({ state: "visible" });
    await pickInFindingsMenu(page, "More filters");
    await page.getByRole("combobox", { name: "Created date" }).click();
    await page
      .getByRole("option", { name: "Custom range", exact: true })
      .click();
    await page.getByLabel("From", { exact: true }).fill("2026-03-08");
    await page.getByLabel("Through", { exact: true }).fill("2026-03-08");
    await page
      .getByLabel("Time zone", { exact: true })
      .fill("America/New_York");
    await page
      .getByRole("button", { name: "Apply filters", exact: true })
      .click();
    await page.waitForFunction(
      () => document.querySelectorAll(".finding-list-row").length === 2,
    );
    assert.equal(
      await page
        .locator(".finding-list-row")
        .first()
        .getAttribute("data-finding-id"),
      records[2]!.id,
    );
    await page.screenshot({ path: `${output}/custom-range.png` });
    // Pasting >200 characters into the shared #agents search must not crash #findings.
    await page.goto(`${app.origin}/#agents`);
    const sharedSearch = page.getByRole("searchbox", {
      name: "Search",
      exact: true,
    });
    await sharedSearch.waitFor({ state: "visible" });
    await sharedSearch.fill("x".repeat(250));
    assert.equal((await sharedSearch.inputValue()).length, 200);
    await page.locator("#findings-nav").click();
    await page.locator("[data-inbox-ready]").waitFor({ state: "visible" });
    assert.equal(
      await page.getByText("Could not load this view.").isVisible(),
      false,
    );
    await page.close();
  } finally {
    await browser.close();
  }
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify(
      {
        passed: true,
        checks: [
          "DST calendar boundaries",
          "sorting before pagination",
          "invalid ranges and time zones",
          "REST/MCP parity",
          "custom date UI and URL persistence",
        ],
      },
      null,
      2,
    ),
  );
} finally {
  await mcpPool.end();
  await app.close();
}
