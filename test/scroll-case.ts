import { saveElementPicture } from "./element-picture.ts";
import { checkPage } from "./ui-audit.ts";
import { reviewUnmeasuredContrast } from "./ui-contrast.ts";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { chromium } from "playwright";
import { createLux } from "./local-server.ts";
import { projectSchema, agentSchema } from "../src/domain.ts";
const directory = await mkdtemp(join(tmpdir(), "lux-repair-ui-"));
const app = await createLux({ directory, port: 0, worker: false });
const project = app.store.insert(
  "project",
  projectSchema.parse({ name: "Shop", origin: "https://shop.example" }),
);
const agent = app.store.insert(
  "agent",
  agentSchema.parse({
    mode: "first",
    projectId: project.id,
    name: "Find shop bugs",
  }),
);
const { repairSettingsSchema } = await import("../src/repair-plan.ts");
let settings = repairSettingsSchema.parse({ enabled: false });
let attempts: any[] = [];
let fail = false;
let failStatus = false;
let statusReads = 0;
let createRequests = 0;
const source = await app.runner.startRun(agent.id);
app.store.update("run", source.id, { state: "completed" });
const finding = app.store.insert("finding", {
  runId: source.id,
  projectId: project.id,
  status: "confirmed",
  severity: "medium",
  title: "Keep the latest selected palette",
  surface: "/",
  basis: "Latest user choice",
  expected: "Green remains selected",
  actual: "Red replaces green",
  steps: "Paste red, then green",
  evidenceIds: [],
  fingerprint: "fixture",
  assertion: { field: "body", operator: "contains", value: "green" },
});
const original = app.server.listeners("request")[0] as any;
app.server.removeAllListeners("request");
app.server.on("request", async (req, res) => {
  if (
    req.url === `/api/findings/${finding.id}/repair` &&
    req.method === "POST"
  ) {
    createRequests++;
    attempts = [
      {
        id: source.id,
        state: "running",
        createdAt: new Date(Date.now() - 120000).toISOString(),
        maxMinutes: settings.maxMinutes,
        repair: { findingId: finding.id, repository: "acme/shop", revision: 1 },
      },
    ];
    res.writeHead(201, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: source.id }));
    return;
  }
  if (req.url?.startsWith(`/api/projects/${project.id}/repairs`)) {
    if (req.method === "GET") {
      statusReads++;
      if (failStatus) {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Could not refresh fix status." }));
        return;
      }
    }
    if (req.method === "PUT") {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      if (fail) {
        res.writeHead(409, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            error: "Connect GitHub with repository write access.",
          }),
        );
        return;
      }
      settings = repairSettingsSchema.parse(
        JSON.parse(Buffer.concat(chunks).toString()),
      );
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        settings,
        attempts,
        reviewUrl: "#reviews",
      }),
    );
    return;
  }
  if (req.url === "/api/reviews/repositories") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        repositories: [{ id: 1, full_name: "acme/shop" }],
        hasMore: false,
      }),
    );
    return;
  }
  if (req.url === "/api/deployments/github") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        installations: [
          { installation_id: 42, account_login: "gholtzap" },
          { installation_id: 43, account_login: "acme" },
        ],
      }),
    );
    return;
  }
  return original(req, res);
});
const output = "artifacts/repair/ui";
await mkdir(output, { recursive: true });
const browser = await chromium.launch(
  process.platform === "darwin" ? { channel: "chrome" } : {},
);
const reports: any[] = [];
const mode = process.argv[2]!;
const inner = 900;
console.log("CASE", mode);
// Lintapple is resolved from the installed CLI package without adding a dependency.
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
try {
  for (const width of [1440])
    for (const theme of ["dark"] as const) {
      const context = await browser.newContext({
        viewport: { width, height: 900 },
        colorScheme: theme,
      });
      const page = await context.newPage();
      let go!: () => void;
      const gate = new Promise<void>((r) => {
        go = r;
      });
      if (mode.includes("late")) {
        const path = mode.includes("history")
          ? "**/api/history/search"
          : `**/api/runs/${source.id}`;
        await page.route(path, async (route) => {
          console.log("GATED", mode, path);
          await gate;
          await route.continue();
        });
      }
      await page.addInitScript(() => {
        const sizes = () => {
          const button = document.querySelector(".agent-fix-summary");
          const rect = button?.getBoundingClientRect();
          return [
            scrollY,
            rect?.y,
            document.documentElement.scrollHeight,
            ...[
              ".agent-open-bugs",
              ".agent-run-history",
              ".agent-configuration",
              ".agent-detail-top",
            ].map(
              (selector) =>
                document.querySelector(selector)?.getBoundingClientRect()
                  .height,
            ),
            document.activeElement?.tagName,
            document.activeElement?.className,
            document.documentElement.style.cssText,
            document.body?.style.cssText,
          ];
        };
        let last = "";
        const tick = () => {
          const value = JSON.stringify(sizes());
          if (value !== last) {
            last = value;
            console.log("MOVE", Math.round(performance.now()), value);
          }
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
        const old = window.scrollTo;
        window.scrollTo = function (...args: unknown[]) {
          console.log(
            "SCROLLTO",
            JSON.stringify(args),
            new Error().stack?.slice(0, 220),
          );
          Reflect.apply(old, window, args);
        };
      });
      page.on("console", (m) => {
        if (/^(MOVE|SCROLLTO)/.test(m.text()))
          console.log(mode, m.text().replaceAll("\n", " "));
      });
      const mark = async (label: string) =>
        console.log(
          "MARK",
          mode,
          label,
          JSON.stringify(
            await page.evaluate(() => {
              const button = [...document.querySelectorAll("button")].find(
                (b) => b.textContent?.startsWith("Automatic fixes"),
              );
              return {
                scrollY,
                y: button?.getBoundingClientRect().y,
                doc: document.documentElement.scrollHeight,
                focus: document.activeElement === button,
                time: Math.round(performance.now()),
                scrollers: [...document.querySelectorAll("*")]
                  .filter((e) => e.scrollTop)
                  .map((e) => [e.className, e.scrollTop]),
              };
            }),
          ),
        );
      await page.goto(app.origin + `/#agent/${agent.id}`);
      const dialog = page.getByRole("dialog");
      const fixes = page.getByRole("button", { name: /^Automatic fixes/ });
      const openSettings = async () => {
        await fixes.press("Enter");
        await dialog
          .getByRole("heading", { name: "Automatic fixes", exact: true })
          .waitFor();
        await dialog.getByRole("switch", { name: "Draft fixes" }).waitFor();
      };
      const save = async () => {
        const saved = page.waitForResponse(
          (response) =>
            response.request().method() === "PUT" &&
            new URL(response.url()).pathname ===
              `/api/projects/${project.id}/repairs`,
        );
        await dialog
          .getByRole("button", { name: "Save", exact: true })
          .press("Enter");
        return saved;
      };
      await fixes.filter({ hasText: /Off|On/ }).waitFor();
      if (!mode.includes("late") && !mode.startsWith("fast"))
        await page.getByRole("link", { name: "View result" }).waitFor();
      await fixes.scrollIntoViewIfNeeded();

      await mark("before-open");
      await openSettings();
      await mark("opened");
      go();
      await page.getByRole("link", { name: "View result" }).waitFor();
      await mark("loaded");
      await page.waitForLoadState("networkidle");
      const audit = async (state: string) => {
        await mark(state);
        if (mode.includes("person")) return;
        // Tall enough for the whole report, so its action bar covers none of it.
        if (state.startsWith("finding-"))
          await page.setViewportSize({ width, height: 2400 });
        await page.mouse.move(0, 0);
        const report = await checkPage(page, policy);
        // Text over a row divider cannot be measured automatically; measure it.
        await mark("lint");
        const contrastProof = await reviewUnmeasuredContrast(
          page,
          report.findings,
        );
        const measured = new Set(contrastProof.map((proof) => proof.selector));
        reports.push({ width, theme, state, ...report, contrastProof });
        await writeFile(
          `${output}/${width}-${theme}-${state}.json`,
          JSON.stringify({ ...report, contrastProof }, null, 2),
        );
        await mark("contrast");
        await page.screenshot({
          path: `${output}/${width}-${theme}-${state}.png`,
          fullPage: true,
        });
        await mark("full");
        if (mode.includes("old")) await dialog.screenshot();
        else if (await page.getByRole("dialog").isVisible())
          await saveElementPicture(
            page.getByRole("dialog"),
            `${output}/${width}-${theme}-${state}-dialog.png`,
          );
        await mark("picture");
        assert.deepEqual(
          report.findings.filter((finding) => !measured.has(finding.selector)),
          [],
        );
        await page.setViewportSize({ width, height: 900 });
      };
      await audit("disabled");
      assert.equal(
        await dialog.getByRole("button", { name: "Refresh fixes" }).count(),
        0,
      );
      await dialog.getByRole("switch", { name: "Draft fixes" }).click();
      await dialog
        .getByRole("combobox", { name: "Repository" })
        .selectOption("acme/shop");
      const buildRow = dialog.getByRole("button", {
        name: /^Build and checks/,
      });
      assert.match(await buildRow.innerText(), /Defaults/);
      await buildRow.click();
      await dialog.getByRole("textbox", { name: "Start script" }).waitFor();
      assert.equal(
        await dialog.getByRole("textbox", { name: "Check 1" }).inputValue(),
        "test",
      );
      assert.equal(
        await dialog.getByRole("textbox", { name: "Folder 1" }).inputValue(),
        "src",
      );
      await dialog.getByRole("button", { name: "Add check" }).click();
      await dialog.getByRole("textbox", { name: "Check 2" }).fill("typecheck");
      await audit("build-and-checks");
      // Removing a row by keyboard goes on to the row that adds one. A second
      // Enter must not remove another row or close the window.
      await dialog.getByRole("button", { name: "Add check" }).click();
      await dialog.getByRole("button", { name: "Remove check 3" }).focus();
      await page.keyboard.press("Enter");
      const checks = dialog.getByRole("group", { name: "Check", exact: true });
      assert.equal(await checks.getByRole("textbox").count(), 2);
      assert.equal(
        await page.evaluate(() => document.activeElement?.textContent),
        "Add check",
      );
      await page.keyboard.press("Enter");
      assert.equal(await checks.getByRole("textbox").count(), 3);
      assert.equal(
        await dialog.getByRole("textbox", { name: "Check 2" }).inputValue(),
        "typecheck",
      );
      await dialog.getByRole("button", { name: "Remove check 3" }).click();
      await dialog.getByRole("button", { name: "Back", exact: true }).click();
      assert.match(await buildRow.innerText(), /Custom/);
      // 10 min down to 5 min, and $1.00 down to $0.50.
      for (let step = 0; step < 5; step++)
        await dialog
          .getByRole("button", { name: "Decrease time limit" })
          .click();
      for (let step = 0; step < 2; step++)
        await dialog
          .getByRole("button", { name: "Decrease cost limit" })
          .click();
      await dialog.getByText("5 min", { exact: true }).waitFor();
      await dialog.getByText("$0.50", { exact: true }).waitFor();
      await mark("before-save");
      assert.equal((await save()).status(), 200);
      await dialog.waitFor({ state: "hidden" });
      assert.equal(settings.enabled, true);
      assert.equal(settings.repository, "acme/shop");
      assert.equal(settings.installationId, 42);
      assert.deepEqual(settings.checkScripts, ["test", "typecheck"]);
      assert.deepEqual(settings.sourcePaths, ["src"]);
      assert.equal(settings.maxMinutes, 5);
      assert.equal(settings.maxCostCents, 50);
      await fixes
        .filter({ hasText: "On · acme/shop" })

        .waitFor();
      await mark("after-save");
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
      );
      await mark("settled");
      const end = await fixes.boundingBox();
      if (end && (end.y > inner || end.y < 0)) {
        const data = (await page.screenshot()).toString("base64");
        for (let i = 0; i < data.length; i += 3000)
          console.log("SHOT", mode, i, data.slice(i, i + 3000));
      }
      await context.close();
    }
} finally {
  await browser.close();
  console.log("requests", statusReads, createRequests);
  await app.close();
  await rm(directory, { recursive: true, force: true });
}
