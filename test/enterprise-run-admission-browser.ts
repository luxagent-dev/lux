import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { enterpriseFixture } from "./enterprise-fixture.ts";
import { enterpriseBrowser } from "./enterprise-browser.ts";
import { enterpriseStorage } from "./enterprise-storage.ts";
import { seal } from "../src/secrets.ts";
import { startQueuedRun } from "../src/run-admission.ts";
import { PostgresStore } from "../src/postgres.ts";
const f = await enterpriseFixture("run-admission-browser"),
  storage = await enterpriseStorage();
Object.assign(process.env, {
  NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "pk_test_offline",
  CLERK_SECRET_KEY: "sk_test_offline",
  CLERK_WEBHOOK_SIGNING_SECRET: "offline",
});
const user = `user_admission_browser_${randomUUID().replaceAll("-", "")}`;
const owner = (await f.call(user, "/workspaces", "POST", { name: "Acme" })).data
  .owner;
const call = (path: string, method = "GET", body?: unknown) =>
  f.call(user, path, method, body, owner);
await call("/account", "PUT", { monthlyMinutes: 200, concurrentRuns: 1 });
await f.pool.query(
  "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,$2,true)",
  [owner, seal(`offline-${randomUUID()}`, `${owner}:openai`)],
);
const agents = [];
for (let index = 0; index < 2; index++) {
  const project = (
    await call("/projects", "POST", {
      name: `Staging ${index}`,
      origin: `https://staging-${index}.example.test`,
    })
  ).data;
  agents.push(
    (
      await call("/agents", "POST", {
        projectId: project.id,
        name: index ? "Checkout tests" : "Active test",
        model: "gpt-6.2-sol",
        maxMinutes: 1,
        maxCostCents: 100,
      })
    ).data,
  );
}
assert.equal(
  (await call(`/agents/${agents[0].id}/runs`, "POST", {})).status,
  201,
);
const agent = agents[1],
  app = await enterpriseBrowser(f, "run-admission");
try {
  for (const width of [1440, 390])
    for (const theme of ["light", "dark"] as const) {
      const { page, context } = await app.page(user, owner, width, theme);
      await page.goto(new URL(`#agent/${agent.id}`, page.url()).toString());
      const run = page.getByRole("button", { name: "Run now", exact: true });
      if (width === 390) await run.tap();
      else {
        await run.focus();
        await page.keyboard.press("Enter");
      }
      await page.waitForFunction(
        () =>
          document
            .querySelector(".agent-detail-banner")
            ?.textContent?.includes("Waiting for workspace capacity") ||
          !!document.querySelector("#confirm-start:not(:disabled)"),
      );
      if (await page.locator("#confirm-start").isVisible())
        await page.locator("#confirm-start").click();
      const banner = page
        .locator(".agent-detail-banner")
        .filter({ hasText: "Waiting for workspace capacity" });
      await banner.waitFor();
      assert.deepEqual(
        (await app.audit(page, `${width}-${theme}-waiting`)).findings,
        [],
      );
      const cancel = banner.getByRole("button", {
        name: "Cancel",
        exact: true,
      });
      if (width === 390) await cancel.tap();
      else {
        await cancel.focus();
        await page.keyboard.press("Enter");
      }
      await banner.waitFor({ state: "hidden" });
      assert.equal(
        (await call(`/agents/${agent.id}`)).data.queuedStart,
        undefined,
      );
      await call(`/agents/${agent.id}/runs`, "POST", {});
      await call("/account", "PUT", { monthlyMinutes: 200, concurrentRuns: 2 });
      const upstream = globalThis.fetch;
      globalThis.fetch = async (input, init) => {
        const request = new Request(input, init);
        return request.url.includes("/models/")
          ? new Response("Unavailable", { status: 503 })
          : upstream(input, init);
      };
      try {
        await startQueuedRun(new PostgresStore(owner, f.pool), agent.id);
      } finally {
        globalThis.fetch = upstream;
      }
      await call("/account", "PUT", { monthlyMinutes: 200, concurrentRuns: 1 });
      await page.reload();
      await page
        .locator("#queued-start")
        .getByText("Waiting to retry the start", { exact: true })
        .waitFor();
      assert.deepEqual(
        (await app.audit(page, `${width}-${theme}-retry`)).findings,
        [],
      );
      await page
        .locator("#queued-start")
        .getByRole("button", { name: "Cancel", exact: true })
        .click();
      await page.locator("#queued-start").waitFor({ state: "hidden" });
      await call(`/agents/${agent.id}/runs`, "POST", {});
      await f.pool.query(
        "UPDATE lux_run_admissions SET requested_at=now()-interval '26 hours' WHERE owner=$1 AND agent_id=$2",
        [owner, agent.id],
      );
      await startQueuedRun(new PostgresStore(owner, f.pool), agent.id);
      await page.reload();
      await page
        .getByText(
          "No run slot became available before this request expired.",
          { exact: true },
        )
        .waitFor();
      assert.deepEqual(
        (await app.audit(page, `${width}-${theme}-expired`)).findings,
        [],
      );
      await context.close();
    }
} finally {
  await app.close();
  await storage.close();
  await f.close();
}
