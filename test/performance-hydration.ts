import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { chromium } from "playwright";
import { PostgresStore } from "../src/postgres.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { performanceNext } from "./performance-next.ts";
import { checkPage, expectUI, uiPolicy } from "./ui-audit.mjs";

// Failure cases: server dates differ from the browser's locale or time zone;
// React replaces the server content; the local date stays in the wrong zone.
const output = "artifacts/performance/hydration";
await mkdir(output, { recursive: true });
const app = await performanceNext(".", "UTC");
const browser = await chromium
  .launch(process.platform === "darwin" ? { channel: "chrome" } : {})
  .catch(async (cause) => {
    await app.close();
    throw cause;
  });
const results: unknown[] = [];
try {
  const store = new PostgresStore("clerk:user_performance", app.pool);
  const project = await store.insert(
    "project",
    projectSchema.parse({ name: "Date check", origin: "https://example.test" }),
  );
  const agent = await store.insert(
    "agent",
    agentSchema.parse({
      name: "Date check agent",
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
  for (const width of [390, 1440]) {
    for (const colorScheme of ["light", "dark"] as const) {
      for (const javaScriptEnabled of [false, true]) {
        for (const [locale, timezoneId] of [
          ["de-DE", "Pacific/Auckland"],
          ["en-US", "America/Los_Angeles"],
        ]) {
          const context = await browser.newContext({
            viewport: { width, height: 900 },
            locale,
            timezoneId,
            colorScheme,
            javaScriptEnabled,
          });
          try {
            await context.route(`${app.clerkIssuer}/**`, (route) =>
              route.abort(),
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
            const page = await context.newPage();
            const errors: string[] = [];
            const capture = (message: string) => {
              if (
                /hydration|server rendered|did not match|#(?:418|423|425)/i.test(
                  message,
                )
              )
                errors.push(message);
            };
            page.on("pageerror", (error) => capture(error.message));
            page.on("console", (message) => {
              if (message.type() === "error") capture(message.text());
            });
            const response = await page.goto(
              javaScriptEnabled ? `${app.origin}/#agents` : app.origin,
            );
            if (!javaScriptEnabled) {
              // Next streams the response through an inline reveal script.
              // With all scripts disabled, verify server data rather than hydration.
              const html = await response!.text();
              assert(html.includes(agent.name) && html.includes(run.createdAt));
              await page
                .getByRole("heading", { name: "Findings", exact: true })
                .waitFor();
              await page
                .locator(".finding-list.pending .finding-list-row")
                .first()
                .waitFor();
              await page.screenshot({
                path: `${output}/${width}-${colorScheme}-${locale}-server-feed.png`,
                fullPage: true,
              });
              assert.deepEqual(errors, []);
              results.push({
                width,
                colorScheme,
                javaScriptEnabled,
                locale,
                timezoneId,
                serverFeedIncluded: true,
                errors,
              });
              continue;
            }
            const row = page
              .locator(".agent-list-row")
              .filter({ hasText: agent.name });
            await row.waitFor();
            const local = await page.evaluate((value) => {
              const when = new Date(value);
              const today = new Date();
              const day =
                when.toDateString() === today.toDateString()
                  ? "Today"
                  : "Yesterday";
              return (
                day +
                ", " +
                when.toLocaleTimeString(undefined, {
                  hour: "numeric",
                  minute: "2-digit",
                })
              );
            }, run.createdAt);
            assert.equal(
              await row.locator(".agent-list-detail").innerText(),
              local,
            );
            assert.equal(
              await row
                .getByRole("link", { name: agent.name, exact: true })
                .getAttribute("href"),
              `#agent/${agent.id}`,
            );
            const name = `${width}-${colorScheme}-${locale}-${javaScriptEnabled ? "local" : "server"}`;
            await page.screenshot({
              path: `${output}/${name}.png`,
              fullPage: true,
            });
            results.push({
              width,
              colorScheme,
              javaScriptEnabled,
              locale,
              timezoneId,
              serverTimeZone: "UTC",
              localDate: local,
              errors,
            });
            assert.deepEqual(
              errors,
              [],
              "The saved run must hydrate without replacing server content.",
            );
            if (javaScriptEnabled) {
              const report = await checkPage(page, uiPolicy);
              await writeFile(
                `${output}/${name}.json`,
                JSON.stringify(report, null, 2),
              );
              await expectUI(
                page,
                {
                  attach: async (_name: string, attachment: { body: string }) =>
                    writeFile(
                      `${output}/${name}-attachment.json`,
                      attachment.body,
                    ),
                },
                uiPolicy,
              );
            }
          } finally {
            await context.unrouteAll({ behavior: "ignoreErrors" });
            await context.close();
          }
        }
      }
    }
  }
} finally {
  await writeFile(`${output}/results.json`, JSON.stringify(results, null, 2));
  await browser.close();
  await app.close();
}
