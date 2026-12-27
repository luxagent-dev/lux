// Failure cases: Runs says "No matching runs" when nothing was filtered,
// offers no way to the agents that could run, or offers one when no agent
// exists; a queued run's details show "undefined" for a value it lacks. Real app and store; workers are off, so no run work starts.
// Evidence: test-results/runs-empty/*.png and receipt.json.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Page } from "playwright";
import { createLux } from "./local-server.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";

const output = "test-results/runs-empty";
await mkdir(output, { recursive: true });
const app = await createLux({
  directory: await mkdtemp(join(tmpdir(), "lux-runs-empty-")),
  worker: false,
  port: 0,
});
const browser = await chromium.launch(
  process.platform === "darwin" ? { channel: "chrome" } : {},
);
const checks: string[] = [];

async function openRuns(page: Page) {
  await page.goto(`${app.origin}/#runs`);
  await page.reload();
  await page.getByRole("heading", { name: "Runs", exact: true }).waitFor();
}

try {
  const page = await browser.newPage({
    viewport: { width: 1440, height: 900 },
  });

  // No agent yet: nothing to open.
  await openRuns(page);
  await page.getByText("No runs yet", { exact: true }).waitFor();
  assert.equal(
    await page.getByRole("button", { name: "Open agents" }).count(),
    0,
  );
  await page.screenshot({ path: `${output}/no-agents.png` });
  checks.push("no-agents");

  // An agent that has not run: Runs leads to it.
  const project = app.store.insert(
    "project",
    projectSchema.parse({ name: "Shop", origin: "https://shop.example.test" }),
  );
  const agent = app.store.insert(
    "agent",
    agentSchema.parse({
      projectId: project.id,
      name: "Checkout",
      task: "Buy a product and check the total.",
      maxMinutes: 15,
      maxCostCents: 200,
    }),
  );
  await openRuns(page);
  await page.getByText("No runs yet", { exact: true }).waitFor();
  assert.equal(await page.getByText("No matching runs").count(), 0);
  await page.screenshot({ path: `${output}/no-runs.png` });
  await page.getByRole("button", { name: "Open agents", exact: true }).click();
  await page.waitForURL(/#agents$/);
  checks.push("agents-without-runs");

  // A search that matches nothing says so.
  const run = await app.runner.startRun(agent.id);

  // A run that has only been queued shows the values it has, and no others.
  const facts = async () => {
    await page.goto(`${app.origin}/#run/${run.id}`);
    await page.reload();
    await page
      .getByRole("button", { name: "Run details", exact: true })
      .click();
    const details = page.locator("#run-details");
    await details.getByText("Phase", { exact: true }).waitFor();
    return details
      .locator("dl.facts > div")
      .evaluateAll((rows) =>
        Object.fromEntries(
          rows.map((row) => [
            row.querySelector("dt")!.textContent,
            row.querySelector("dd")!.textContent,
          ]),
        ),
      );
  };
  assert.equal(app.store.get("run", run.id).state, "queued");
  const queued = await facts();
  assert.equal(queued.Phase, "Exploration");
  assert(!("Clean passes" in queued));
  for (const [label, value] of Object.entries(queued))
    assert.doesNotMatch(
      value || "undefined",
      /undefined|null|NaN|Invalid/,
      label,
    );
  await page.screenshot({ path: `${output}/queued-run.png` });
  app.store.update("run", run.id, { cleanPasses: 0 });
  assert.equal((await facts())["Clean passes"], "0");
  checks.push("queued-run-details");

  app.store.update("run", run.id, { state: "completed" });
  await openRuns(page);
  await page
    .getByRole("searchbox", { name: "Search", exact: true })
    .fill("no such run");
  await page.getByText("No matching runs", { exact: true }).waitFor();
  assert.equal(await page.getByText("No runs yet").count(), 0);
  checks.push("search-without-match");

  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify({ checks, passed: true }, null, 2),
  );
} finally {
  await browser.close();
  await app.close();
}
