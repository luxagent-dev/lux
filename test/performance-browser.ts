import { openManualAgentEditor } from "./agent-actions.ts";
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { chromium } from "playwright";
import { performanceNext } from "./performance-next.ts";
import { PostgresStore } from "../src/postgres.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";

const phase = process.env.LUX_PERF_PHASE || "after";
assert(["before", "after"].includes(phase));
const output = "artifacts/performance";
await mkdir(output, { recursive: true });
const before =
  phase === "after"
    ? JSON.parse(await readFile(`${output}/before.json`, "utf8"))
    : undefined;
if (before)
  assert.equal(
    before.version,
    1,
    "Capture a baseline with the current benchmark.",
  );
const production = await performanceNext(process.env.LUX_PERF_NEXT_DIR || ".");
const browser = await chromium
  .launch(process.platform === "darwin" ? { channel: "chrome" } : {})
  .catch(async (cause) => {
    await production.close();
    throw cause;
  });
const samples: Record<string, unknown>[] = [];
try {
  if (before) {
    assert.equal(
      before.nodeVersion,
      process.version,
      "Capture the baseline with the same Node version.",
    );
    assert.equal(
      before.browserVersion,
      browser.version(),
      "Capture the baseline with the same browser version.",
    );
  }
  for (const agents of [0, 20]) {
    if (agents) {
      const store = new PostgresStore(
        "clerk:user_performance",
        production.pool,
      );
      const project = await store.insert(
        "project",
        projectSchema.parse({
          name: "Performance project",
          origin: "https://example.test",
        }),
      );
      for (let index = 0; index < agents; index++)
        await store.insert(
          "agent",
          agentSchema.parse({
            name: `Performance agent ${index}`,
            projectId: project.id,
            task: "Check the documented account behavior.",
          }),
        );
    }
    for (const width of [390, 1440]) {
      for (let repeat = 0; repeat < 3; repeat++) {
        const context = await browser.newContext({
          viewport: { width, height: 900 },
          isMobile: width < 760,
          hasTouch: width < 760,
          colorScheme: "dark",
          reducedMotion: "reduce",
          serviceWorkers: "block",
        });
        const page = await context.newPage();
        {
          await context.addCookies([
            {
              name: "__session",
              value: production.token,
              url: production.origin,
              httpOnly: true,
              sameSite: "Lax",
            },
            {
              name: "__client_uat",
              value: String(production.issuedAt),
              url: production.origin,
            },
          ]);
          await context.route(`${production.clerkIssuer}/**`, (route) =>
            route.abort(),
          );
        }
        const session = await context.newCDPSession(page);
        await session.send("Network.enable");
        await session.send("Network.emulateNetworkConditions", {
          offline: false,
          latency: 150,
          downloadThroughput: 200_000,
          uploadThroughput: 93_750,
          connectionType: "cellular3g",
        });
        await session.send("Emulation.setCPUThrottlingRate", { rate: 4 });
        await session.send("Network.setCacheDisabled", { cacheDisabled: true });
        const errors: string[] = [];
        const excludedErrors: string[] = [];
        page.on("pageerror", (error) => {
          if (error.message.includes('(code="failed_to_load_clerk_js")'))
            excludedErrors.push(error.message);
          else errors.push(error.message);
        });
        for (const surface of agents ? ["dashboard"] : ["dashboard", "home"]) {
          const url =
            surface === "dashboard"
              ? production.origin
              : `${production.origin}/home`;
          await page.goto("about:blank");
          const started = performance.now();
          await page.goto(url, { waitUntil: "domcontentloaded" });
          await (
            surface === "dashboard"
              ? agents
                ? page.getByRole("heading", {
                    name: "Ready to test your app.",
                    exact: true,
                  })
                : page.getByRole("heading", {
                    name: "Lux finds bugs on your app while you sleep",
                    exact: true,
                  })
              : page.getByRole("button", { name: "Run example", exact: true })
          ).waitFor();
          const contentVisibleMs = performance.now() - started;
          await page.waitForLoadState("networkidle");
          const resources = await page.evaluate(() =>
            performance.getEntriesByType("resource").map((entry) => {
              const resource = entry as PerformanceResourceTiming;
              return {
                name: new URL(resource.name).pathname,
                transferBytes: resource.transferSize,
                decodedBytes: resource.decodedBodySize,
              };
            }),
          );
          assert(
            await page.evaluate(
              () => document.documentElement.scrollWidth <= innerWidth,
            ),
          );
          const js = resources.filter((resource) =>
            resource.name.endsWith(".js"),
          );
          samples.push({
            agents,
            width,
            repeat,
            surface,
            contentVisibleMs,
            jsBytes: js.reduce(
              (sum, resource) => sum + resource.decodedBytes,
              0,
            ),
            jsTransferBytes: js.reduce(
              (sum, resource) => sum + resource.transferBytes,
              0,
            ),
            transferBytes: resources.reduce(
              (sum, resource) => sum + resource.transferBytes,
              0,
            ),
            resources,
            excludedErrors,
          });
          if (repeat === 0)
            await page.screenshot({
              path: `${output}/${phase}-${surface}-${width}-${agents}.png`,
            });
          if (surface === "dashboard") {
            if (phase === "after")
              assert.equal(
                resources.filter((resource) => resource.name === "/api/state")
                  .length,
                0,
                "The first view must use server state without another client read.",
              );
            await page.goto(`${production.origin}/#agents`);
            await openManualAgentEditor(page, width < 760);
            if (!agents)
              await page
                .getByLabel("Application URL")
                .fill("https://example.test");
            await page
              .getByRole("button", { name: "More options", exact: true })
              .click();
            await page.getByLabel("Agent name").fill("Slow connection check");
            await page
              .locator("#editor")
              .getByLabel("What should Lux test?")
              .fill("Check account access.");
            await page.locator("#save-editor").click();
            await page.locator("#editor").waitFor({ state: "hidden" });
            {
              const rows = await production.pool.query(
                "SELECT kind FROM lux_records WHERE owner=$1 AND kind IN ('agent','project')",
                ["clerk:user_performance"],
              );
              assert.equal(
                rows.rows.filter((row) => row.kind === "agent").length,
                agents + 1,
              );
              await production.pool.query(
                agents
                  ? "DELETE FROM lux_records WHERE owner=$1 AND kind='agent' AND data->>'name'='Slow connection check'"
                  : "DELETE FROM lux_records WHERE owner=$1 AND kind IN ('agent','project')",
                ["clerk:user_performance"],
              );
            }
          } else {
            await page
              .getByRole("button", { name: "Run example", exact: true })
              .click();
            await page
              .getByRole("heading", {
                name: "Webhook guide links to a missing page",
              })
              .waitFor();
          }
        }
        assert.deepEqual(errors, []);
        await context.unrouteAll({ behavior: "ignoreErrors" });
        await context.close();
        console.log(
          `${phase}: ${agents} agents, ${width}px sample ${repeat + 1}`,
        );
      }
    }
  }
  await writeFile(
    `${output}/${phase}.json`,
    JSON.stringify(
      {
        phase,
        version: 1,
        nodeVersion: process.version,
        browserVersion: browser.version(),
        build:
          "Next.js production, local session verifier, real state API and temporary PostgreSQL",
        network: {
          downloadBytesPerSecond: 200_000,
          latencyMs: 150,
          cpuSlowdown: 4,
        },
        samples,
      },
      null,
      2,
    ),
  );
  if (phase === "after") {
    const comparisons = [];
    for (const agents of [0, 20]) {
      for (const width of [390, 1440]) {
        for (const surface of agents ? ["dashboard"] : ["dashboard", "home"]) {
          const matching = (rows: Record<string, unknown>[]) =>
            rows.filter(
              (row) =>
                row.agents === agents &&
                row.width === width &&
                row.surface === surface,
            );
          const current = matching(samples),
            previous = matching(before.samples);
          if (!current.length) continue;
          const median = (rows: Record<string, unknown>[], key: string) =>
            rows.map((row) => Number(row[key])).sort((a, b) => a - b)[1]!;
          const oldMs = median(previous, "contentVisibleMs"),
            newMs = median(current, "contentVisibleMs");
          const oldBytes = median(previous, "jsBytes"),
            newBytes = median(current, "jsBytes");
          comparisons.push({
            agents,
            width,
            surface,
            beforeContentVisibleMs: oldMs,
            afterContentVisibleMs: newMs,
            timeReduction: 1 - newMs / oldMs,
            beforeJsBytes: oldBytes,
            afterJsBytes: newBytes,
            jsReduction: 1 - newBytes / oldBytes,
          });
        }
      }
    }
    await writeFile(
      `${output}/comparison.json`,
      JSON.stringify(comparisons, null, 2),
    );
    for (const row of comparisons.filter(
      (row) => row.surface === "dashboard",
    )) {
      assert(
        row.jsReduction > 0,
        `${row.width}px: initial JavaScript must decrease`,
      );
      assert(
        row.timeReduction >= 0.5,
        `${row.width}px: workspace content display time must fall by at least 50%`,
      );
    }
    console.log(comparisons);
  }
} finally {
  await browser.close();
  await production.close();
}
