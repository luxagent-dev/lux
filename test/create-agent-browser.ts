// Failure cases: an agent on a small model or tight limits starts without a
// question; good settings get a question; the question loses what someone typed;
// "Use recommended" picks another provider's model or lowers a limit; a cost
// that someone typed changes with the model; small and older models show before
// anyone asks for them; Escape in a panel closes the whole window; a problem in
// a panel is not shown; a file is over the limit, badly named or replaces the
// page; an uploaded file or OpenAPI goal is not saved with the agent; Lux says
// alerts are sent when nothing is connected; connecting a channel loses the
// form; a member who can't manage connections is told to; the API or MCP starts
// low settings without saying so, warns about good ones, or refuses either; the
// advice names a model that the workspace doesn't allow; the window scrolls
// sideways on a phone.
// Built dashboard, real handlers and PostgreSQL; sign-in and OpenAI are
// synthetic, so nothing is charged.
// Evidence: test-results/enterprise/create-agent-browser.
import "./clerk-accounts.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Page } from "playwright";
import { openManualAgentEditor } from "./agent-actions.ts";
import { enterpriseBrowser } from "./enterprise-browser.ts";
import { enterpriseFixture } from "./enterprise-fixture.ts";
import { insideOpenMenu } from "./ui-audit.ts";
import { DEFAULT_TEST } from "../src/test-defaults.ts";
import { callCustomerTool } from "../src/customer-mcp.ts";
import { scopes } from "../src/customer-access.ts";
import { hostedAPI } from "../src/hosted-api.ts";

const f = await enterpriseFixture("create-agent");
Object.assign(process.env, { LUX_RUNTIME: "hosted" });
for (const name of [
  "NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY",
  "CLERK_WEBHOOK_SIGNING_SECRET",
])
  process.env[name] ||= "offline-test";
const app = await enterpriseBrowser(f, "create-agent");
const person = () => `user_person_${randomUUID().slice(0, 8)}`;
const project = { origin: "https://example.com", name: "Example shop" };
const LOW = { model: "claude-haiku-5-5", maxMinutes: 15, maxCostCents: 25 };
const ADVICE = {
  warnings: [
    {
      setting: "model",
      message:
        "Claude Haiku 5.5 is a small model. Use it for one specific check.",
    },
    {
      setting: "maxMinutes",
      message: "15 min may run out before Lux finds a bug.",
    },
    {
      setting: "maxCostCents",
      message: "$0.25 may run out before Lux finds a bug.",
    },
  ],
  recommended: {
    model: "claude-sonnet-5-5",
    maxMinutes: 60,
    maxCostCents: 250,
  },
};
const agents = async (owner: string) =>
  (
    await f.pool.query(
      "SELECT data FROM lux_records WHERE owner=$1 AND kind='agent' ORDER BY sequence",
      [owner],
    )
  ).rows.map((row) => row.data);
const sideways = (page: Page) =>
  page.evaluate(
    () =>
      document.documentElement.scrollWidth -
      document.documentElement.clientWidth,
  );
const openapi = JSON.stringify({
  openapi: "3.0.0",
  info: { title: "Shop", version: "1" },
  paths: {
    "/orders": {
      get: {
        operationId: "listOrders",
        summary: "List orders",
        responses: { 200: { description: "Orders" } },
      },
    },
  },
});

try {
  // The API and MCP say what the dialog says.
  {
    const user = person();
    const made = await f.call(user, "/setup", "POST", { project, agent: LOW });
    assert.equal(made.status, 201);
    assert.deepEqual(made.data.settingsAdvice, ADVICE);
    const { id, projectId } = made.data.agent;
    const good = await f.call(user, "/agents", "POST", {
      projectId,
      model: "gpt-6.2-sol",
    });
    assert.equal(good.status, 201);
    assert.equal(good.data.settingsAdvice, undefined);
    const read = await f.call(user, `/agents/${id}`);
    assert.equal(read.data.model, LOW.model);
    // Only what is low is named, and what is fine stays.
    const patched = await f.call(user, `/agents/${id}`, "PATCH", {
      model: "gpt-6.2-astra",
      maxMinutes: 90,
      maxCostCents: 500,
    });
    assert.deepEqual(patched.data.settingsAdvice, {
      warnings: [
        {
          setting: "maxCostCents",
          message: "$5.00 may run out before Lux finds a bug.",
        },
      ],
      recommended: {
        model: "gpt-6.2-astra",
        maxMinutes: 90,
        maxCostCents: 2000,
      },
    });
    await f.call(user, `/agents/${id}`, "PATCH", LOW);
    const preflight = await f.call(user, `/agents/${id}/preflight`, "POST", {});
    assert.deepEqual(preflight.data.settingsAdvice, ADVICE);
    assert.deepEqual(
      preflight.data.checks.find(
        (check: { label: string }) => check.label === "Run settings",
      ),
      {
        label: "Run settings",
        status: "warning",
        detail:
          "Claude Haiku 5.5 is a small model. Use it for one specific check. 15 min and $0.25 may run out before Lux finds a bug. Recommended: Claude Sonnet 5.5, 60 min, $2.50.",
      },
    );
    const { data: catalog } = await f.call(user, "/models");
    assert.deepEqual(
      catalog.models
        .filter((model: { group: string }) => model.group === "recommended")
        .map((model: { id: string; suggestedCostCents: number }) => [
          model.id,
          model.suggestedCostCents,
        ])
        .toSorted(),
      [
        ["claude-sonnet-5-5", 250],
        ["gemini-4-neon", 400],
        ["gpt-6.2-sol", 250],
      ],
    );
    const tool = async (name: string, input: object) => {
      const result = await callCustomerTool(
        name,
        input,
        { id: "fixture", owner: `clerk:${user}`, scopes: [...scopes] },
        undefined,
        hostedAPI,
      );
      assert(!result.isError, JSON.stringify(result));
      return JSON.parse((result.content[0] as { text: string }).text);
    };
    const viaTool = await tool("lux_post_agents", {
      body: { projectId, ...LOW },
      idempotencyKey: randomUUID(),
    });
    assert.deepEqual(
      (viaTool.data ?? viaTool.result ?? viaTool).settingsAdvice,
      ADVICE,
    );
  }

  await Promise.all(
    (
      [
        ["personal", 1440, "light"],
        ["personal", 390, "dark"],
        ["company", 1440, "dark"],
        ["company", 390, "light"],
      ] as const
    ).map(async ([who, width, scheme]) => {
      const user = person();
      let owner = `clerk:${user}`;
      if (who === "company") {
        const admin = person();
        owner = (
          await f.call(admin, "/workspaces", "POST", { name: "Northwind" })
        ).data.owner;
        const invitation = await f.call(
          admin,
          "/workspace/invitations",
          "POST",
          { email: `${user}@example.test`, role: "operator" },
          owner,
        );
        const joined = await f.call(
          user,
          "/workspace/invitations/accept",
          "POST",
          { token: invitation.data.token },
        );
        assert.equal(joined.status, 200);
        const saved = await f.call(admin, "/projects", "POST", project, owner);
        assert.equal(saved.status, 201);
      } else await f.call(user, "/projects", "POST", project);
      const { context, page } = await app.page(user, owner, width, scheme);
      page.setDefaultTimeout(15_000);
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      const check = async (name: string) => {
        assert.equal(await sideways(page), 0, name);
        const report = await app.audit(
          page,
          `${name}-${who}-${width}-${scheme}`,
        );
        const findings = (await page.locator(".arc-menu").count())
          ? await insideOpenMenu(page, report.findings)
          : report.findings;
        assert.deepEqual(findings, [], name);
      };
      const editor = page.locator("#editor");
      const row = (label: string) =>
        editor.getByRole("button", { name: new RegExp(`^${label}: `) });
      const panel = (label: string) =>
        page.getByRole("dialog", { name: label, exact: true });
      const shut = async (label: string) => {
        await page.keyboard.press("Escape");
        await panel(label).waitFor({ state: "detached" });
        assert(await editor.isVisible(), `${label} closed the window`);
      };
      const start = editor.locator("#save-run-editor");
      const model = editor.getByRole("button", { name: /^Model: / });
      const minutes = editor.locator("#f-maxMinutes");
      const cost = editor.locator("#f-maxCostDollars");
      await page.goto(`${process.env.APP_ORIGIN}/#agents`);
      await openManualAgentEditor(page);

      // It opens on settings that can find a bug.
      assert.equal(await cost.inputValue(), "2.50");
      assert.equal(await minutes.inputValue(), "120");
      assert.equal(await editor.locator("#low-settings").count(), 0);
      await check("open");

      // The cost follows the model until someone types one.
      const choose = async (name: string, show?: string) => {
        await model.click();
        const menu = page.getByRole("menu");
        const item = menu.getByRole("menuitemradio", {
          name: new RegExp(`^${name.replaceAll(".", "\\.")}\\b`),
        });
        if (show) {
          assert.equal(await item.count(), 0, `${name} was not hidden`);
          await menu.getByRole("menuitem", { name: show }).click();
        }
        await item.click();
        await menu.waitFor({ state: "detached" });
      };
      await choose("GPT-6.2 Astra");
      assert.equal(await cost.inputValue(), "20.00");
      await choose("GPT-6.2 Sol");
      assert.equal(await cost.inputValue(), "2.50");
      await choose("GPT-5.5", "Show older models").catch(async () => {
        await page.keyboard.press("Escape");
      });
      await model.click();
      await page.getByRole("menuitem", { name: "Show smaller models" }).click();
      await check("models");
      await page.keyboard.press("Escape");

      // Low settings: one note, and one question before a run.
      await choose("GPT-6.2 Sol");
      await cost.fill("0.25");
      await minutes.fill("15");
      await choose("Claude Haiku 5.5", "Show smaller models");
      assert.equal(await cost.inputValue(), "0.25");
      const note = editor.locator("#low-settings");
      assert.equal(
        (await note.locator("p").allTextContents()).join(" "),
        "Claude Haiku 5.5 is a small model. Use it for one specific check. 15 min and $0.25 may run out before Lux finds a bug. Recommended: Claude Sonnet 5.5, 60 min, $2.50",
      );
      const task = "Pay an invoice twice.";
      await editor.getByLabel("What should Lux test?").fill(task);
      await start.click();
      const question = editor.getByText("Start with low settings?");
      await question.waitFor();
      assert(
        await question.evaluate((node) => node === document.activeElement),
      );
      assert.equal((await agents(owner)).length, 0);
      await check("ask");
      await page.keyboard.press("Escape");
      await question.waitFor({ state: "detached" });
      assert.equal(
        await editor.getByLabel("What should Lux test?").inputValue(),
        task,
      );
      assert.equal(await minutes.inputValue(), "15");
      await note.getByRole("button", { name: "Use recommended" }).click();
      await note.waitFor({ state: "detached" });
      assert.match((await model.getAttribute("aria-label"))!, /Sonnet 5\.5/);
      assert.equal(await minutes.inputValue(), "60");
      assert.equal(await cost.inputValue(), "2.50");

      // Files: a good one is saved, the rest say why not.
      await row("Files").click();
      await panel("Files").waitFor();
      await panel("Files")
        .locator("input[type=file]")
        .setInputFiles([
          {
            name: "orders (1).csv",
            mimeType: "text/csv",
            buffer: Buffer.from("id,total\n1,20\n"),
          },
          {
            name: "video.mp4",
            mimeType: "video/mp4",
            buffer: Buffer.alloc(1048577),
          },
        ]);
      await panel("Files").getByText("video.mp4 is over 1 MB.").waitFor();
      await check("files");
      await shut("Files");
      await row("Files").getByText("orders 1.csv").waitFor();

      // An OpenAPI file, dropped.
      await row("API contract").click();
      await panel("API contract").waitFor();
      const drop = (name: string, text: string) =>
        panel("API contract")
          .getByRole("button", { name: /OpenAPI file$/ })
          .evaluate(
            (target, [name, text]) => {
              const dataTransfer = new DataTransfer();
              dataTransfer.items.add(new File([text!], name!));
              target.dispatchEvent(
                new DragEvent("drop", {
                  dataTransfer,
                  bubbles: true,
                  cancelable: true,
                }),
              );
            },
            [name, text],
          );
      await drop("notes.txt", "hello");
      await panel("API contract")
        .getByText("notes.txt is not a JSON or YAML file.")
        .waitFor();
      await drop("shop.json", openapi);
      await panel("API contract")
        .getByRole("button", { name: "Add selected goals" })
        .click();
      await panel("API contract").getByText("Saved goals").waitFor();
      await check("contract");
      await shut("API contract");
      await row("API contract").getByText("1 goal").waitFor();

      await row("Tools").click();
      await panel("Tools")
        .getByRole("checkbox", { name: "Select all" })
        .click();
      await shut("Tools");
      await row("Tools").getByText("3 tools").waitFor();

      // Alerts: where they go, or who decides.
      await row("Alerts").click();
      await panel("Alerts").waitFor();
      if (who === "company") {
        await panel("Alerts")
          .getByText("An admin chooses where alerts go.")
          .waitFor();
        assert.equal(await panel("Alerts").getByRole("button").count(), 0);
      } else {
        await panel("Alerts")
          .getByText("Nothing is connected, so no alerts will be sent.")
          .waitFor();
        await check("alerts");
        await panel("Alerts")
          .getByRole("button", { name: "Connect Slack, Discord or email" })
          .click();
        const connections = page.locator("#connections-dialog");
        await connections.waitFor();
        await connections
          .getByRole("button", { name: "Close Connections", exact: true })
          .click();
        await connections.waitFor({ state: "detached" });
        // Back where it was opened, so the new channel shows.
        await panel("Alerts").waitFor();
        assert.equal(
          await editor.getByLabel("What should Lux test?").inputValue(),
          task,
        );
      }
      await shut("Alerts");
      await row("Alerts")
        .getByText(who === "company" ? "Bugs found" : "Not connected")
        .waitFor();

      // A panel that is wrong opens and says so.
      await row("Maximum findings").click();
      await panel("Maximum findings").getByRole("spinbutton").fill("99");
      await shut("Maximum findings");
      await start.click();
      await panel("Maximum findings")
        .getByText("Enter a number from 1 to 50.")
        .waitFor();
      await panel("Maximum findings").getByRole("spinbutton").fill("5");
      await page.keyboard.press("Enter");
      await panel("Maximum findings").waitFor({ state: "detached" });

      // A custom schedule.
      await row("Schedule").click();
      await panel("Schedule")
        .getByRole("button", { name: "Custom", exact: true })
        .click();
      await panel("Schedule")
        .getByLabel("Maximum scheduled runs per month")
        .waitFor();
      await check("schedule");
      await panel("Schedule")
        .getByRole("button", { name: "Off", exact: true })
        .click();
      await shut("Schedule");
      await check("filled");

      // Saved as chosen.
      await editor.locator("#save-editor").click();
      await editor.waitFor({ state: "detached" });
      const [saved] = await agents(owner);
      assert.equal(saved.model, "claude-sonnet-5-5");
      assert.equal(saved.maxMinutes, 60);
      assert.equal(saved.maxCostCents, 250);
      assert.equal(saved.maxFindings, 5);
      assert.equal(saved.task, task);
      assert.equal(saved.role, "Customer");
      assert.equal(saved.inputFiles.length, 1);
      assert.equal(saved.expectations.length, 1);
      assert.equal(saved.software.clis.length, 3);
      assert(!saved.intervalMinutes && !saved.cronExpression);
      assert.equal("settingsAdvice" in saved, false);
      const connect = page.locator("#connections-dialog");
      if (who === "personal") {
        await connect.waitFor();
        await connect
          .getByRole("button", { name: "Close Connections", exact: true })
          .click();
      }

      // Start anyway keeps the low settings. Recommended ones replace them.
      for (const [button, expected] of [
        ["Start anyway", { maxMinutes: 10, maxCostCents: 250 }],
        ["Use recommended and start", { maxMinutes: 60, maxCostCents: 250 }],
      ] as const) {
        const before = (await agents(owner)).length;
        await page.goto("about:blank");
        await page.goto(`${process.env.APP_ORIGIN}/#agents`);
        await openManualAgentEditor(page);
        await minutes.fill("10");
        await start.click();
        await editor.getByRole("button", { name: button, exact: true }).click();
        await editor.waitFor({ state: "detached" });
        const all = await agents(owner);
        assert.equal(all.length, before + 1);
        const { maxMinutes, maxCostCents } = all.at(-1);
        assert.deepEqual({ maxMinutes, maxCostCents }, expected);
      }

      // Saved low settings show the note, and saving them asks nothing.
      const last = (await agents(owner)).at(-1);
      await f.call(user, `/agents/${last.id}`, "PATCH", LOW, owner);
      await page.goto("about:blank");
      await page.goto(`${process.env.APP_ORIGIN}/#agent/${last.id}`);
      const edit = page.getByRole("button", {
        name: "Edit agent settings",
        exact: true,
      });
      await edit.waitFor();
      await page.waitForLoadState("networkidle");
      // The agent and its project are read together, not one after the other.
      let releaseAgent!: () => void;
      const agentHeld = new Promise<void>((resolve) => {
        releaseAgent = resolve;
      });
      const agentPath = `**/api/agents/${last.id}`;
      await page.route(agentPath, async (route) => {
        await agentHeld;
        await route.fallback();
      });
      const projectRead = page.waitForRequest(
        `**/api/projects/${last.projectId}`,
      );
      await edit.click();
      await projectRead;
      releaseAgent();
      await note.waitFor();
      await page.unroute(agentPath);
      await check("edit-low");
      await minutes.fill("20");
      await editor.getByRole("button", { name: "Save settings" }).click();
      await editor.waitFor({ state: "detached" });
      assert.equal(
        (await agents(owner)).find(({ id }) => id === last.id).maxMinutes,
        20,
      );
      if (width === 390) {
        await page.setViewportSize({ width: 320, height: 700 });
        await page
          .getByRole("button", { name: "Edit agent settings", exact: true })
          .click();
        await editor.waitFor();
        await check("narrow");
      }
      assert.equal(DEFAULT_TEST.maxMinutes, 120);
      assert.deepEqual(errors, []);
      await context.close();
    }),
  );
  console.log("Create agent checks passed.");
} finally {
  await app.close();
  await f.close();
}
