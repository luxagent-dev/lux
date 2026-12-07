import { mkdir, readFile, writeFile } from "node:fs/promises";
import { chromium } from "playwright";
import type { Page } from "playwright";
import { createLux } from "./local-server.ts";
import { checkPage } from "./ui-audit.ts";
import { reviewUnmeasuredContrast } from "./ui-contrast.ts";
import type { enterpriseFixture } from "./enterprise-fixture.ts";

// Sections of the workspace settings page, reached from Settings.
const workspaceSections = [
  "General",
  "Members",
  "Sign-in and security",
  "Service accounts",
  "Policies",
  "Data and retention",
  "Audit log",
  "Private connectors",
];

export async function enterpriseBrowser(
  fixture: Awaited<ReturnType<typeof enterpriseFixture>>,
  name: string,
) {
  const output = `test-results/enterprise/${name}-browser`;
  await mkdir(output, { recursive: true });
  const app = await createLux({
    directory: `${output}/local`,
    worker: false,
    port: 0,
  });
  process.env.APP_ORIGIN = app.origin;
  const browser = await chromium.launch();
  const reports: unknown[] = [];
  return {
    output,
    async page(
      user: string,
      workspace: string,
      width: number,
      colorScheme: "light" | "dark",
      sessionId?: string,
    ) {
      const context = await browser.newContext({
        viewport: { width, height: width === 390 ? 844 : 960 },
        colorScheme,
        reducedMotion: "reduce",
        hasTouch: width === 390,
      });
      await context.addCookies([
        { name: "lux_workspace", value: workspace, url: app.origin },
      ]);
      const page = await context.newPage();
      await page.route("**/api/**", async (route) => {
        const incoming = route.request();
        const url = new URL(incoming.url());
        const result = await fixture.call(
          user,
          url.pathname.replace(/^\/api/, "") + url.search,
          incoming.method(),
          incoming.postData() ? JSON.parse(incoming.postData()!) : undefined,
          undefined,
          undefined,
          await incoming.allHeaders(),
          sessionId,
        );
        await route.fulfill({
          status: result.status,
          headers: Object.fromEntries(result.response.headers),
          body:
            typeof result.data === "string"
              ? result.data
              : JSON.stringify(result.data),
        });
      });
      await page.goto(app.origin);
      return { context, page };
    },
    async openSettings(page: Page, width: number, label: string) {
      const settings =
        width === 390
          ? page
              .getByRole("navigation", { name: "Mobile navigation" })
              .getByRole("button", { name: "Settings", exact: true })
          : page.getByRole("button", { name: "Settings", exact: true });
      const section = workspaceSections.includes(label);
      await settings.click();
      await page
        .getByRole(width === 390 ? "button" : "menuitem", {
          name: section ? "Workspace settings" : label,
          exact: true,
        })
        .click();
      if (!section) return;
      // The phone Settings sheet acts after it closes.
      if (width === 390)
        await page.locator("#mobile-menu-panel").waitFor({ state: "hidden" });
      if (width === 390)
        await page
          .getByLabel("Settings section", { exact: true })
          .selectOption({ label });
      else
        await page
          .getByRole("navigation", { name: "Workspace settings" })
          .getByRole("link", { name: label, exact: true })
          .click();
      await page
        .locator("#workspace-settings-title", { hasText: label })
        .waitFor();
    },
    async audit(page: Page, label: string) {
      const report = await checkPage(
        page,
        JSON.parse(await readFile("ui-policy.json", "utf8")),
      );
      const screenshot = `${output}/${label}.png`;
      await page.screenshot({ path: screenshot });
      await writeFile(
        `${output}/${label}.json`,
        JSON.stringify(report, null, 2),
      );
      const contrastProof = await reviewUnmeasuredContrast(
        page,
        report.findings,
      );
      const measured = new Set(contrastProof.map((proof) => proof.selector));
      reports.push({
        label,
        screenshot,
        findings: report.findings,
        contrastProof,
      });
      return {
        ...report,
        findings: report.findings.filter(
          (finding) => !measured.has(finding.selector),
        ),
      };
    },
    async close() {
      await writeFile(
        `${output}/receipt.json`,
        JSON.stringify(
          {
            identity:
              "Fixture identity; built dashboard and real PostgreSQL handlers",
            reports,
          },
          null,
          2,
        ),
      );
      await browser.close();
      await app.close();
    },
  };
}
