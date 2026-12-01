import { checkPage } from "./ui-audit.ts";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Page } from "playwright";
import { createLux } from "./local-server.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { COST_LIMIT_OVERAGE, COST_LIMIT_STOP } from "../src/run-cost-copy.ts";
import { openManualAgentEditor } from "./agent-actions.ts";

// Every disclosure in the workspace uses the same row: a full-width button
// with its label on the left and a chevron on the right. The browser's
// default triangle marker must not appear anywhere in the workspace.
const directory = await mkdtemp(join(tmpdir(), "lux-disclosure-"));
const output = "test-results/disclosures";
await mkdir(output, { recursive: true });
const app = await createLux({ directory, worker: false, port: 0 });
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
const browser = await chromium.launch();
const reports: unknown[] = [];
const project = app.store.insert(
  "project",
  projectSchema.parse({ name: "Shop", origin: "https://example.com" }),
);
const agent = app.store.insert(
  "agent",
  agentSchema.parse({
    mode: "first",
    projectId: project.id,
    name: "Checkout",
    expectations: [
      {
        method: "POST",
        path: "/orders",
        goal: "Create a paid order.",
        expected: "Orders require payment.",
        source: {
          kind: "openapi",
          name: "contract.yaml",
          location: "paths./orders.post",
          excerpt: "Orders require payment before confirmation.",
        },
      },
    ],
  }),
);

async function nativeMarkers(page: Page) {
  // The bug feed's day groups draw their own chevron and hide the marker.
  return page.evaluate(
    () =>
      [...document.querySelectorAll("summary")].filter(
        (summary) => !summary.closest(".bug-feed-day"),
      ).length,
  );
}

async function expectDisclosure(page: Page, label: string) {
  const trigger = page.getByRole("button", { name: label, exact: true });
  await trigger.waitFor({ state: "visible" });
  assert.equal(await trigger.getAttribute("aria-expanded"), "false", label);
  assert.equal(await trigger.locator("svg").count(), 1, `${label} chevron`);
  const row = await trigger.evaluate((element) => {
    const label = element.querySelector("span")!.getBoundingClientRect();
    const icon = element.querySelector("svg")!.getBoundingClientRect();
    const box = element.getBoundingClientRect();
    return { label: label.left - box.left, icon: box.right - icon.right };
  });
  assert(row.label < 2, `${label} starts at the row's left edge`);
  assert(row.icon < 8, `${label} chevron sits at the row's right edge`);
  await trigger.focus();
  await page.keyboard.press("Enter");
  assert.equal(await trigger.getAttribute("aria-expanded"), "true", label);
  // Audit the settled layout, not the panel's opening transition.
  await page.waitForFunction(
    () => !document.querySelector("[data-starting-style], [data-ending-style]"),
  );
  return trigger;
}

async function audit(page: Page, state: string, width: number) {
  assert.equal(await nativeMarkers(page), 0, `${state} has a native marker`);
  reports.push({ width, state, ...(await checkPage(page, policy)) });
  await page.screenshot({ path: `${output}/${width}-${state}.png` });
}

try {
  for (const width of [390, 1440]) {
    const page = await browser.newPage({
      viewport: { width, height: 960 },
      colorScheme: "dark",
    });
    await page.goto(app.origin + "/#agents");
    await openManualAgentEditor(page);
    assert(await page.getByText(COST_LIMIT_STOP, { exact: true }).isVisible());
    assert(
      await page.getByText(COST_LIMIT_OVERAGE, { exact: true }).isVisible(),
    );
    assert.equal(
      await page.getByText("Final cost may exceed this limit.").count(),
      0,
    );
    assert.equal(
      await page
        .getByRole("button", { name: "Additional instructions", exact: true })
        .count(),
      0,
    );
    assert.equal(await page.locator("#f-systemPrompt").count(), 0);
    await page.locator("#f-task").waitFor();
    await audit(page, "single-brief", width);
    await page.getByRole("button", { name: "Cancel", exact: true }).click();

    await page.keyboard.press("Control+k");
    await page.getByRole("textbox", { name: "Advanced command" }).waitFor();
    await expectDisclosure(page, "Syntax");
    await page.getByText("API operations").waitFor();
    await audit(page, "syntax", width);
    await page.keyboard.press("Escape");

    await page.goto(`${app.origin}/#agent/${agent.id}`);
    await page.reload();
    await expectDisclosure(page, "Assignment details");
    await expectDisclosure(page, "View source text");
    await page
      .getByText("Orders require payment before confirmation.")
      .waitFor();
    await audit(page, "assignment", width);
    await page.close();
  }
  await writeFile(`${output}/report.json`, JSON.stringify(reports, null, 2));
  assert(
    reports.every(
      (report) => (report as { findings?: unknown[] }).findings?.length === 0,
    ),
    "Inspect the saved Lintapple report.",
  );
} finally {
  await browser.close();
  await app.close();
  await rm(directory, { recursive: true, force: true });
}
