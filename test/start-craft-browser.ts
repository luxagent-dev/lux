import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { createLux } from "./local-server.ts";
import { setupSchema } from "../src/domain.ts";
import { checkPage } from "./ui-audit.ts";
import { COST_LIMIT_OVERAGE, COST_LIMIT_STOP } from "../src/run-cost-copy.ts";

const directory = await mkdtemp(join(tmpdir(), "lux-start-browser-"));
const output = "test-results/start-craft";
await mkdir(output, { recursive: true });
process.env.OPENAI_API_KEY = "offline-test-not-real";
const app = await createLux({ directory, worker: false, port: 0 });
const browser = await chromium.launch();
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
const receipts: unknown[] = [];
try {
  for (const width of [320, 390, 1440])
    for (const colorScheme of ["light", "dark"] as const) {
      const context = await browser.newContext({
        viewport: { width, height: 960 },
        colorScheme,
        reducedMotion: "reduce",
      });
      const page = await context.newPage();
      const input = setupSchema.parse({
        project: {
          origin: `https://target-${width}-${colorScheme}.example.test`,
        },
        agent: {
          name: "Dailyo",
          task: "Find reproducible bugs.",
          maxCostCents: 100,
        },
      });
      const project = app.store.insert("project", input.project);
      const agent = app.store.insert("agent", {
        ...input.agent,
        projectId: project.id,
      });
      let ready = false;
      let starts = 0;
      await page.route("**/api/agents/*/preflight", async (route) => {
        const response = await route.fetch();
        const result = await response.json();
        await route.fulfill({
          json: {
            ...result,
            ready,
            checks: [
              {
                label: "Projected cost limit",
                status: "pass",
                detail: "$1.00",
              },
              {
                label: "OpenAI access",
                status: ready ? "pass" : "fail",
                detail: ready
                  ? "Ready"
                  : "Add an OpenAI key in account settings.",
              },
              {
                label: "Target access",
                status: "warning",
                detail: "The target may permit browser access.",
              },
            ],
          },
        });
      });
      await page.route("**/api/agents/*/runs", async (route) => {
        starts++;
        await route.continue();
      });
      const audit = async (state: string) => {
        await page.mouse.move(0, 0);
        const report = await checkPage(page, policy);
        const name = `${width}-${colorScheme}-${state}`;
        await writeFile(
          `${output}/${name}.json`,
          JSON.stringify(report, null, 2),
        );
        await page.screenshot({
          path: `${output}/${name}.png`,
          fullPage: true,
        });
        receipts.push({
          width,
          colorScheme,
          actualTheme: await page.locator("html").getAttribute("data-mode"),
          state,
          ...report,
        });
        const unresolved = report.findings.filter(
          (f) => f.rule === "text-contrast" && f.status === "unresolved",
        );
        // Keep the raw checker report. Axe compares different page elements behind
        // an opaque modal across wrapped lines; measure those rendered colors
        // independently, requiring opaque backgrounds and unobscured text.
        const contrasts = await page.evaluate(
          (selectors) =>
            selectors.map((selector) => {
              const el = document.querySelector(selector)!;
              const color = (value: string) => {
                const n = value.match(/[\d.]+/g)!.map(Number);
                return { rgb: n.slice(0, 3), alpha: n[3] ?? 1 };
              };
              const foreground = color(getComputedStyle(el).color);
              let background: ReturnType<typeof color> | undefined;
              let effects = false;
              for (
                let node: Element | null = el;
                node;
                node = node.parentElement
              ) {
                const s = getComputedStyle(node);
                effects ||=
                  Number(s.opacity) !== 1 ||
                  s.filter !== "none" ||
                  s.backdropFilter !== "none" ||
                  s.mixBlendMode !== "normal" ||
                  s.textShadow !== "none";
                const c = color(s.backgroundColor);
                if (!background && c.alpha === 1) background = c;
              }
              const range = document.createRange();
              range.selectNodeContents(el);
              const unobscured = [...range.getClientRects()].every((r) =>
                [0.1, 0.5, 0.9].every((f) => {
                  const top = document.elementFromPoint(
                    r.x + r.width * f,
                    r.y + r.height / 2,
                  );
                  return top === el || Boolean(top && el.contains(top));
                }),
              );
              const luminance = (rgb: number[]) =>
                rgb
                  .map((v) => {
                    const c = v / 255;
                    return c <= 0.04045
                      ? c / 12.92
                      : ((c + 0.055) / 1.055) ** 2.4;
                  })
                  .reduce(
                    (sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i]!,
                    0,
                  );
              const a = luminance(foreground.rgb),
                b = background ? luminance(background.rgb) : NaN;
              return {
                selector,
                foreground,
                background,
                effects,
                unobscured,
                leaf: el.children.length === 0,
                ratio: (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05),
              };
            }),
          unresolved.map((f) => f.selector),
        );
        await writeFile(
          `${output}/${name}-contrast.json`,
          JSON.stringify(contrasts, null, 2),
        );
        assert.equal(
          report.findings.length,
          unresolved.length,
          `${name}: actionable UI finding`,
        );
        for (const contrast of contrasts) {
          assert(
            contrast.leaf &&
              !contrast.effects &&
              contrast.unobscured &&
              contrast.foreground.alpha === 1 &&
              contrast.background?.alpha === 1,
            `${name}: text contrast remains unmeasured`,
          );
          assert(
            contrast.ratio >= 4.5,
            `${name}: contrast ${contrast.ratio}:1`,
          );
        }
      };
      await page.goto(`${app.origin}/#agent/${agent.id}`);
      await page
        .getByRole("button", { name: "Edit assignment", exact: true })
        .click();
      await page.getByLabel("Projected cost limit (USD)").waitFor();
      assert(
        await page.getByText(COST_LIMIT_STOP, { exact: true }).isVisible(),
      );
      assert(
        await page.getByText(COST_LIMIT_OVERAGE, { exact: true }).isVisible(),
      );
      await audit("limits");
      await page
        .locator("#editor")
        .getByRole("button", { name: "Cancel", exact: true })
        .click();
      await page.getByRole("button", { name: "Run now", exact: true }).click();
      await page.locator("#preflight-dialog").waitFor();
      assert.equal(await page.locator(".preflight-check.pass").count(), 0);
      assert.equal(starts, 0);
      await audit("blocked");
      await page
        .locator("#preflight-dialog")
        .getByRole("button", { name: "Cancel", exact: true })
        .click();
      ready = true;
      await page
        .getByRole("button", { name: "Run now", exact: true })
        .evaluate((button) => {
          (button as HTMLButtonElement).click();
          (button as HTMLButtonElement).click();
        });
      await page.getByRole("button", { name: "Pause", exact: true }).waitFor();
      assert.equal(starts, 1, "One intent must create one start request");
      assert(await page.locator("#preflight-dialog").isHidden());
      assert.equal(
        app.store.list("run").filter((run) => run.agentId === agent.id).length,
        1,
      );
      assert(
        await page
          .locator('svg[role="status"] circle:has(animate)')
          .evaluateAll((elements) =>
            elements.every(
              (el) => getComputedStyle(el).visibility === "hidden",
            ),
          ),
      );
      await audit("running");
      await context.close();
    }
  await writeFile(
    `${output}/browser-journey.json`,
    JSON.stringify({ passed: true, paidCalls: 0, receipts }, null, 2),
  );
} finally {
  await browser.close();
  await app.close();
  await rm(directory, { recursive: true, force: true });
}
