import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { createLux } from "./local-server.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { scheduleDue } from "../src/schedule.ts";
import { checkPage } from "./ui-audit.ts";
import { reviewUnmeasuredContrast } from "./ui-contrast.ts";
const output = "test-results/agent-organization";
await mkdir(output, { recursive: true });
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
const browser = await chromium.launch();
const reports: unknown[] = [];
try {
  for (const boundedHistory of [false, true]) {
    const directory = await mkdtemp(join(tmpdir(), "lux-agent-organization-"));
    const app = await createLux({
      directory,
      worker: false,
      port: 0,
      boundedHistory,
    });
    try {
      for (const width of [320, 390, 1440])
        for (const colorScheme of ["light", "dark"] as const) {
          app.store.db.exec("DELETE FROM records");
          const project = app.store.insert(
            "project",
            projectSchema.parse({
              name: "Storefront",
              origin: "https://shop.example.test",
            }),
          );
          const agents = [
            "Alpha checkout",
            "Beta account recovery",
            "Zulu invoices",
          ].map((name, index) => {
            const agent = app.store.insert("agent", {
              ...agentSchema.parse({
                name,
                projectId: project.id,
                intervalMinutes: index === 2 ? 60 : 0,
              }),
              nextRunAt: index === 2 ? Date.now() - 1000 : undefined,
            });
            app.store.db
              .prepare(
                "UPDATE records SET data=json_set(data,'$.createdAt',?) WHERE id=?",
              )
              .run(
                new Date(Date.now() - 3000 + index * 1000).toISOString(),
                agent.id,
              );
            return agent;
          });
          const page = await browser.newPage({
            viewport: { width, height: 900 },
            colorScheme,
            reducedMotion: "reduce",
          });
          page.setDefaultTimeout(10000);
          await page.goto(app.origin + "/#agents");
          const names = () =>
            page.locator(".agent-list .row-link").allTextContents();
          const choose = async (label: string, option: string) => {
            await page
              .getByRole("combobox", { name: label, exact: true })
              .click();
            await page
              .getByRole("option", { name: option, exact: true })
              .click();
          };
          const action = async (name: string, label: string) => {
            await page
              .getByRole("button", { name: `Actions for ${name}`, exact: true })
              .click();
            if (label === "Archive") {
              const menuReport = await checkPage(page, policy);
              reports.push({
                boundedHistory,
                width,
                colorScheme,
                state: "actions",
                ...menuReport,
              });
              assert.deepEqual(menuReport.findings, []);
              await page.screenshot({
                path: `${output}/${boundedHistory ? "bounded" : "local"}-${width}-${colorScheme}-actions.png`,
                fullPage: true,
              });
            }
            await page
              .getByRole("menuitem", { name: label, exact: true })
              .click();
          };
          await page.getByRole("combobox", { name: "Sort agents" }).waitFor();
          await choose("Sort agents", "Name");
          await page.waitForFunction(
            () =>
              document.querySelector(".agent-list .row-link")?.textContent ===
              "Alpha checkout",
          );
          assert.deepEqual(
            await names(),
            agents.map((agent) => agent.name),
          );
          await choose("Sort agents", "Custom order");
          const boundary = async (
            name: string,
            direction: string,
            disabled: boolean,
          ) => {
            await page
              .getByRole("button", { name: `Actions for ${name}`, exact: true })
              .click();
            assert.equal(
              await page
                .getByRole("menuitem", {
                  name: `Move ${direction}`,
                  exact: true,
                })
                .getAttribute("aria-disabled"),
              disabled ? "true" : null,
            );
            await page.keyboard.press("Escape");
            await page.getByRole("menu").waitFor({ state: "hidden" });
          };
          await boundary("Zulu invoices", "up", true);
          await boundary("Alpha checkout", "down", true);
          await page
            .getByRole("searchbox", { name: "Search", exact: true })
            .fill("Beta account recovery");
          await page
            .getByRole("button", { name: "Actions for Zulu invoices" })
            .waitFor({ state: "hidden" });
          await boundary("Beta account recovery", "up", false);
          await boundary("Beta account recovery", "down", false);
          await page
            .getByRole("searchbox", { name: "Search", exact: true })
            .fill("");
          await action("Alpha checkout", "Move up");
          await page.waitForFunction(
            () =>
              document.querySelectorAll(".agent-list .row-link")[1]
                ?.textContent === "Alpha checkout",
          );
          await page.reload();
          await page
            .getByRole("button", { name: "Actions for Zulu invoices" })
            .waitFor();
          assert.deepEqual(await names(), [
            "Zulu invoices",
            "Alpha checkout",
            "Beta account recovery",
          ]);
          await action("Zulu invoices", "Archive");
          await page
            .getByRole("button", { name: "Actions for Zulu invoices" })
            .waitFor({ state: "hidden" });
          const archived = app.store.get("agent", agents[2]!.id);
          assert(archived.archivedAt);
          assert.equal(scheduleDue(archived), false);
          assert.equal(archived.nextRunAt, undefined);
          const state = await (
            await page.request.get(app.origin + "/api/state")
          ).json();
          const blocked = await page.request.post(
            `${app.origin}/api/agents/${archived.id}/runs`,
            {
              headers: {
                origin: app.origin,
                "x-lux-csrf": state.csrf,
                "content-type": "application/json",
              },
              data: {},
            },
          );
          assert.equal(blocked.status(), 409);

          await choose("Agent view", "Archived");
          await page
            .getByRole("button", { name: "Actions for Zulu invoices" })
            .waitFor();
          assert.deepEqual(await names(), ["Zulu invoices"]);
          const report = await checkPage(page, policy);
          reports.push({ boundedHistory, width, colorScheme, ...report });
          assert.deepEqual(report.findings, []);
          await page.screenshot({
            path: `${output}/${boundedHistory ? "bounded" : "local"}-${width}-${colorScheme}-archived.png`,
            fullPage: true,
          });
          await action("Zulu invoices", "Restore and resume schedule");
          await page
            .getByRole("button", { name: "Actions for Zulu invoices" })
            .waitFor({ state: "hidden" });
          assert.equal(
            app.store.get("agent", agents[2]!.id).archivedAt,
            undefined,
          );
          assert(app.store.get("agent", agents[2]!.id).nextRunAt! > Date.now());
          await choose("Agent view", "Not archived");
          await action("Beta account recovery", "Delete");
          await page.getByRole("alertdialog").waitFor();
          const confirmationReport = await checkPage(page, policy);
          const contrastProof = await reviewUnmeasuredContrast(
            page,
            confirmationReport.findings,
          );
          await page.screenshot({
            path: `${output}/${boundedHistory ? "bounded" : "local"}-${width}-${colorScheme}-delete-confirmation.png`,
            fullPage: true,
          });
          reports.push({
            boundedHistory,
            width,
            colorScheme,
            state: "delete confirmation",
            ...confirmationReport,
            contrastProof,
          });
          const proved = new Set(contrastProof.map((proof) => proof.selector));
          assert.deepEqual(
            confirmationReport.findings.filter(
              (finding) => !proved.has(finding.selector),
            ),
            [],
          );
          await page
            .getByRole("alertdialog")
            .getByRole("button", { name: "Delete agent", exact: true })
            .click();
          await page
            .getByRole("button", { name: "Actions for Beta account recovery" })
            .waitFor({ state: "hidden" });
          await page.reload();
          await page
            .getByRole("button", { name: "Actions for Zulu invoices" })
            .waitFor();
          assert.deepEqual(await names(), ["Zulu invoices", "Alpha checkout"]);
          await page.screenshot({
            path: `${output}/${boundedHistory ? "bounded" : "local"}-${width}-${colorScheme}.png`,
            fullPage: true,
          });
          await page.close();
        }
    } finally {
      await app.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify(
      {
        passed: true,
        synthetic: true,
        command:
          "node --import ./test/offline-openai.ts test/agent-organization-browser.ts",
        reports,
      },
      null,
      2,
    ),
  );
} finally {
  await browser.close();
}
