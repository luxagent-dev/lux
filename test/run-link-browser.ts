import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { chromium } from "playwright";
import { PostgresStore } from "../src/postgres.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { performanceNext } from "./performance-next.ts";
import { checkPage, uiPolicy } from "./ui-audit.mjs";

// Failure cases: fragments never reach the server; sign-in loses the run or
// query; public anchors redirect; hash-only navigation is missed; an existing
// session loops through sign-in; signed-out visitors can read protected runs.
const output = "test-results/run-link";
await mkdir(output, { recursive: true });
const app = await performanceNext(".");
const browser = await chromium.launch(
  process.platform === "darwin" ? { channel: "chrome" } : {},
);
const results: unknown[] = [];
try {
  const store = new PostgresStore("clerk:user_performance", app.pool);
  const project = await store.insert(
    "project",
    projectSchema.parse({ name: "Run link", origin: "https://example.test" }),
  );
  const agent = await store.insert(
    "agent",
    agentSchema.parse({
      name: "Discord run link",
      task: "Check account access.",
      projectId: project.id,
    }),
  );
  const run = await store.insert("run", {
    agentId: agent.id,
    scheduled: false,
    source: "api",
    model: agent.model,
    snapshot: { agent, project },
    state: "completed",
    phase: "explore",
    verifierSessionIds: [],
    actions: 0,
    deadline: Date.now() + 60000,
    cleanPasses: 0,
    discoveryVersion: 0,
  });
  for (const width of [1440, 390]) {
    for (const colorScheme of ["light", "dark"] as const) {
      const context = await browser.newContext({
        viewport: { width, height: 900 },
        colorScheme,
      });
      try {
        // Clerk's external login is not mocked as a successful login. Verify
        // the redirect contract, then use the real server session verifier.
        await context.route("https://clerk.lux.test/**", (route) =>
          route.abort(),
        );
        const page = await context.newPage();
        for (const hash of ["", "#home", "#unknown"]) {
          await page.goto(app.origin + "/" + hash);
          await page
            .getByRole("link", { name: "Sign in", exact: true })
            .waitFor();
          assert.equal(new URL(page.url()).pathname, "/");
        }
        for (const hash of [
          `#run/${run.id}`,
          `#agent/${agent.id}`,
          "#finding/example",
          "#agents",
          "#runs",
          "#findings",
          "#reviews",
          "#usage",
          "#feed",
        ]) {
          const destination = "/?from=discord" + hash;
          await page.goto(app.origin + destination);
          await page.waitForURL((url) => url.pathname === "/sign-in");
          assert.equal(
            new URL(page.url()).searchParams.get("redirect_url"),
            destination,
          );
        }
        await page.goto(app.origin);
        await page
          .getByRole("link", { name: "Sign in", exact: true })
          .waitFor();
        await page.evaluate((id) => {
          window.location.hash = `run/${id}`;
        }, run.id);
        await page.waitForURL((url) => url.pathname === "/sign-in");
        const destination = new URL(page.url()).searchParams.get(
          "redirect_url",
        );
        assert.equal(destination, `/#run/${run.id}`);
        assert.equal(
          (
            await context.request.get(`${app.origin}/api/runs/${run.id}`)
          ).status(),
          401,
        );
        await context.addCookies([
          {
            name: "__session",
            value: app.token,
            url: app.origin,
            httpOnly: true,
            sameSite: "Lax",
          },
          {
            name: "__client_uat",
            value: String(app.issuedAt),
            url: app.origin,
          },
        ]);
        await page.goto(app.origin + destination);
        await page
          .getByRole("heading", { name: "Discord run link", exact: true })
          .waitFor();
        await page
          .getByRole("heading", {
            name: "No confirmed bugs found",
            exact: true,
          })
          .waitFor();
        assert.equal(new URL(page.url()).hash, `#run/${run.id}`);
        assert.equal(
          (
            await context.request.get(`${app.origin}/api/runs/${run.id}`)
          ).status(),
          200,
        );
        await page.screenshot({
          path: `${output}/${width}-${colorScheme}.png`,
          fullPage: true,
        });
        const report = await checkPage(page, uiPolicy);
        await writeFile(
          `${output}/${width}-${colorScheme}-ui.json`,
          JSON.stringify(report, null, 2),
        );
        results.push({
          width,
          colorScheme,
          destination,
          returnedToRun: true,
          uiFindings: report.findings.length,
        });
        assert.deepEqual(report.findings, []);
      } finally {
        await context.close();
      }
    }
  }
} finally {
  await writeFile(`${output}/results.json`, JSON.stringify(results, null, 2));
  await browser.close();
  await app.close();
}
