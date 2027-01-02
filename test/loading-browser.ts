// Loading states keep the frame and known content, hold space for the rest,
// and never move what is already on screen when data arrives.
// Ways this can fail, each checked below at phone and desktop widths in both
// color schemes:
// - The workspace boots to a blank page or spinner instead of its frame.
// - A slow load waits silently with no way to retry.
// - A run or finding page hides its known title while details load.
// - The page title moves when the details arrive.
// - A finding opened from a link shows a stand-in word as its title.
// - A section or dialog loads as an unlabeled spinner or a dialog titled "Loading".
// Screenshots and results land in artifacts/loading for review.
import { findScreen } from "../app/design/screens.ts";
import { releaseCases } from "../scripts/test-cases.mjs";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Page, type Request } from "playwright";
import { createLux } from "./local-server.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";

const runReady = findScreen("run")!.ready;
const output = "artifacts/loading";
await mkdir(output, { recursive: true });
const directory = await mkdtemp(join(tmpdir(), "lux-loading-"));
const app = await createLux({ directory, worker: false, port: 0 });
const browser = await chromium.launch(
  process.platform === "darwin" ? { channel: "chrome" } : {},
);
const project = app.store.insert(
  "project",
  projectSchema.parse({ name: "Demo", origin: "https://example.test" }),
);
const agent = app.store.insert(
  "agent",
  agentSchema.parse({
    name: "Checkout agent",
    task: "Check checkout.",
    projectId: project.id,
  }),
);
const run = await app.runner.startRun(agent.id);
app.store.update("run", run.id, { state: "completed" });
const repository = app.store.insert(
  "project",
  projectSchema.parse({ origin: "https://github.com/northwind/invoices" }),
);
const repositoryAgent = app.store.insert(
  "agent",
  agentSchema.parse({ name: "Invoice code", projectId: repository.id }),
);
app.store.insert("run", {
  ...app.store.get("run", run.id),
  id: undefined,
  agentId: repositoryAgent.id,
  projectId: repository.id,
  snapshot: { agent: repositoryAgent, project: repository },
} as never);
const finding = app.store.insert("finding", {
  projectId: project.id,
  runId: run.id,
  title: "Saved text is missing",
  severity: "medium",
  surface: "/account",
  expected: "Saved text remains after reload.",
  actual: "Saved text is missing after reload.",
  basis: "The saved text must remain.",
  steps: "Save text and reload.",
  evidenceIds: [],
  status: "confirmed",
  fingerprint: "loading-states",
});

async function agentButtons(page: Page) {
  const box = async (role: "button" | "heading", name: string) =>
    (await page.getByRole(role, { name, exact: true }).boundingBox())!;
  return {
    edit: await box("button", "Edit agent settings"),
    run: await box("button", "Run now"),
    title: await box("heading", "Latest findings"),
  };
}

type Case = {
  name: string;
  hold: string | RegExp;
  path: string;
  check: (page: Page) => Promise<void>;
  setup?: (page: Page) => Promise<void>;
  // A locator that must not move between the loading and loaded states.
  anchor?: (page: Page) => ReturnType<Page["locator"]>;
  // Boxes that must keep their place and size when the data arrives.
  still?: typeof agentButtons;
  loaded?: (page: Page) => Promise<void>;
};

const status = (page: Page, name: string) =>
  page.getByRole("status", { name, exact: true }).first();
const heading = (page: Page, name: string) =>
  page.getByRole("heading", { level: 1, name, exact: true });

const cases: Case[] = [
  ...["agents", "runs"].map((list): Case => ({
    name: list,
    path: "/#" + list,
    hold: "**/api/history/search",
    setup: async (page) => {
      await page.route("**/api/state*", async (route) => {
        const response = await route.fetch();
        await route.fulfill({
          response,
          json: { ...(await response.json()), bounded: true },
        });
      });
    },
    check: async (page) => {
      await status(page, "Loading " + list).waitFor();
      assert(!(await page.locator(".slow-notice").isVisible()));
    },
    loaded: async (page) => {
      await page
        .locator(
          list === "agents" ? ".agent-list-row .name" : ".run-row .run-agent",
        )
        .first()
        .waitFor();
      assert.equal(await page.locator(".slow-notice").count(), 0);
    },
  })),
  {
    name: "invalid-project",
    hold: "**/api/findings/search",
    path: "/#findings?projectId=broken",
    check: async (page) => {
      await page
        .getByText("This finding view link has invalid filters.")
        .waitFor();
      assert.equal(await page.locator(".finding-list.pending").count(), 0);
    },
    loaded: async (page) => {
      await page.getByRole("button", { name: "Reset view" }).click();
      await page.locator('[data-inbox-ready="true"]').waitFor();
    },
  },
  ...["create", "join"].map((flow): Case => ({
    name: flow,
    path: flow === "create" ? "/#new-workspace" : "/?workspaceInvite=missing",
    hold: "**/chunks/workspace-onboarding-*.js",
    setup: async (page) => {
      await page.route("**/api/state*", async (route) => {
        const response = await route.fetch();
        await route.fulfill({
          response,
          json: { ...(await response.json()), hosted: true },
        });
      });
    },
    check: async (page) => {
      await status(page, "Loading").waitFor();
      const line = await page
        .locator(".pending .placeholder-line")
        .first()
        .boundingBox();
      assert(line && line.x > 0 && line.y > 0);
    },
    anchor: (page) => page.locator(".onboarding-body"),
    loaded: async (page) => {
      await page.locator(".onboarding-body h1").waitFor();
    },
  })),
  // An agent that tests an app, and one that reads a repository.
  ...[
    ["agent-history", agent.id],
    ["repository-agent-history", repositoryAgent.id],
  ].map(([name, id]): Case => ({
    name: name!,
    hold: "**/api/history/search",
    path: `/#agent/${id}`,
    setup: async (page) => {
      await page.route("**/api/state*", async (route) => {
        const response = await route.fetch();
        await route.fulfill({
          response,
          json: { ...(await response.json()), bounded: true },
        });
      });
    },
    check: async (page) => {
      const edit = page.getByRole("button", { name: "Edit agent settings" });
      await edit.waitFor();
      await page.getByText("Loading latest result…").waitFor();
      if (page.viewportSize()!.width <= 390) {
        // Edit and Run now are two equal buttons, easy to tap, under the title.
        const { edit: box, run: start, title } = await agentButtons(page);
        assert.equal(await edit.innerText(), "Edit");
        assert(box.width >= 44 && box.height >= 44, JSON.stringify(box));
        assert(Math.abs(box.width - start.width) <= 1);
        assert.equal(box.height, start.height);
        assert.equal(box.y, start.y);
        assert(Math.abs(box.x - title.x) <= 1);
      }
      await page.getByRole("button", { name: "Run now", exact: true }).focus();
      await page.keyboard.press("Shift+Tab");
      const focus = await page.evaluate(() => {
        const button = document.activeElement!;
        const editFocused = button.matches(
          'button[aria-label="Edit agent settings"]',
        );
        const style = getComputedStyle(button);
        const width = parseFloat(style.outlineWidth);
        return {
          editFocused,
          fits:
            width > 0 &&
            button.getBoundingClientRect().left >=
              width + parseFloat(style.outlineOffset),
        };
      });
      assert(focus.editFocused);
      if (page.viewportSize()!.width <= 390)
        assert(focus.fits, "The keyboard outline fits inside the phone screen");
    },
    still: agentButtons,
    loaded: async (page) => {
      await page
        .getByText("Loading latest result…")
        .waitFor({ state: "detached" });
      await page.locator(".agent-run-history a").first().waitFor();
    },
  })),
  {
    name: "workspace",
    hold: "**/api/state",
    // Findings has a fixed title; Home's title waits for its counts.
    path: "/#findings",
    check: async (page) => {
      await status(page, "Loading your workspace").waitFor();
      await heading(page, "Findings").waitFor();
      assert(
        await page.getByText("Findings", { exact: true }).first().isVisible(),
      );
      assert(await page.getByText(/Loading your Lux workspace/).isHidden());
      assert(await page.locator(".lux-workspace").isVisible());
    },
    anchor: (page) => heading(page, "Findings"),
    loaded: async (page) => {
      await status(page, "Loading your workspace").waitFor({
        state: "detached",
      });
    },
  },
  {
    name: "run",
    hold: new RegExp(`/api/runs/${run.id}(/revision)?([?]|$)`),
    path: `/#run/${run.id}`,
    check: async (page) => {
      await status(page, "Loading run").waitFor();
      assert.equal(await page.locator(runReady).count(), 0);
      await heading(page, "Checkout agent").waitFor();
      await page.getByRole("link", { name: "All runs" }).waitFor();
    },
    anchor: (page) => heading(page, "Checkout agent"),
    loaded: async (page) => {
      await page.getByRole("tab", { name: "Details" }).waitFor();
      await page.locator(runReady).waitFor();
      await page
        .getByRole("heading", { name: finding.title, exact: true })
        .waitFor();
    },
  },
  {
    name: "finding",
    hold: `**/api/findings/${finding.id}/queue`,
    path: `/#finding/${finding.id}`,
    check: async (page) => {
      await status(page, "Loading finding").waitFor();
      await heading(page, finding.title).waitFor();
    },
    anchor: (page) => heading(page, finding.title),
    loaded: async (page) => {
      await page.getByText(finding.expected, { exact: true }).waitFor();
    },
  },
  {
    // Older findings are not on the workspace's first page of findings.
    name: "finding-link",
    hold: `**/api/findings/${finding.id}/queue`,
    path: `/#finding/${finding.id}`,
    setup: async (page) => {
      await page.route("**/api/state*", async (route) => {
        const response = await route.fetch();
        const body = await response.json();
        if (Array.isArray(body.findings))
          body.findings = body.findings.filter(
            (item: { id: string }) => item.id !== finding.id,
          );
        await route.fulfill({ response, json: body });
      });
    },
    check: async (page) => {
      await status(page, "Loading finding").waitFor();
      assert.equal(
        await page.locator(".finding-page").getByRole("heading").count(),
        2,
        "Only Expected and Happened are named before the finding loads",
      );
      assert.equal(await page.locator(".finding-page h1").count(), 0);
      assert.equal(await page.getByText("Finding", { exact: true }).count(), 0);
    },
    anchor: (page) => page.locator(".queue-detail-card").first(),
    loaded: async (page) => {
      await heading(page, finding.title).waitFor();
      await page.getByText(finding.expected, { exact: true }).waitFor();
    },
  },
  {
    // The list's code can arrive after the workspace does.
    name: "findings-code",
    hold: "**/chunks/finding-inbox-*.js",
    path: "/#findings",
    check: async (page) => {
      await status(page, "Loading your workspace").waitFor();
      await page.locator(".sidebar-projects").waitFor({ state: "attached" });
      await heading(page, "Findings").waitFor();
    },
    anchor: (page) => heading(page, "Findings"),
    loaded: async (page) => {
      await page.getByText(finding.title, { exact: true }).first().waitFor();
    },
  },
  {
    name: "section",
    hold: "**/chunks/repairs-*.js",
    path: `/#agent/${agent.id}`,
    check: async (page) => {
      const pending = status(page, "Loading automatic fixes");
      await pending.waitFor();
      const row = page.locator(".agent-fix-summary").first();
      assert.match(await row.innerText(), /Automatic fixes/);
      assert.equal(
        await page.locator(".kumo-loader, [class*=loader]").count(),
        0,
      );
    },
    anchor: (page) => page.locator(".agent-fix-summary").first(),
  },
  {
    name: "dialog",
    hold: "**/chunks/chat-settings-*.js",
    path: `/?notification=connected#agent/${agent.id}`,
    check: async (page) => {
      const dialog = page.getByRole("dialog", { name: "Connections" });
      await dialog.waitFor();
      await status(page, "Loading Connections").waitFor();
      assert.equal(
        await page.getByRole("dialog", { name: "Loading" }).count(),
        0,
      );
    },
  },
];

const results: unknown[] = [];
const failures: unknown[] = [];
try {
  for (const [width, colorScheme] of releaseCases([320, 390, 1440], [
    "light",
    "dark",
  ] as const))
    for (const item of width === 320
      ? cases.filter((item) => item.name.endsWith("agent-history"))
      : cases) {
      const name = `${width}-${colorScheme}-${item.name}`;
      const context = await browser.newContext({
        viewport: { width, height: 900 },
        colorScheme,
      });
      const page = await context.newPage();
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.clock.install();
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      await page.route("**/api/account/webhooks", (route) =>
        route.fulfill({ json: [] }),
      );
      await item.setup?.(page);
      const history = item.name === "agents" || item.name === "runs";
      let requests = 0;
      let firstRequest: Request | undefined;
      await page.route(item.hold, async (route) => {
        // Using the page also reads the other list, and the first agents'
        // runs, ahead of a visit. Only this page's own list is counted.
        if (history) {
          const query = route.request().postDataJSON();
          if (
            query.kind !== (item.name === "agents" ? "agent" : "run") ||
            query.agentId
          )
            return route.continue();
        }
        if (history && ++requests > 1) return route.continue();
        if (history) firstRequest = route.request();
        await held;
        if (history) return route.fulfill({ json: { items: [] } });
        await route.continue();
      });
      try {
        await page.goto(`${app.origin}${item.path}`);
        await item.check(page);
        // Placeholders wait 150ms, then fade in over 280ms of real time.
        await page.clock.runFor(600);
        await page.waitForTimeout(500);
        await page.mouse.move(0, 0);
        await page.screenshot({ path: `${output}/${name}-loading.png` });
        const before = await item.anchor?.(page).boundingBox();
        const still = await item.still?.(page);
        // Data waits offer a retry. Code chunks fail fast to an error view.
        if (
          ![
            "create",
            "join",
            "invalid-project",
            "agent-history",
            "repository-agent-history",
            "findings-code",
            "section",
            "dialog",
          ].includes(item.name)
        ) {
          await page.clock.runFor(8000);
          await page
            .getByText("This is taking longer than usual.")
            .first()
            .waitFor();
          assert(
            await page
              .getByRole("button", { name: "Try again" })
              .first()
              .isVisible(),
          );
          await page.screenshot({ path: `${output}/${name}-slow.png` });
          // The notice appears over a finding instead of pushing it down.
          if (before && item.name.startsWith("finding")) {
            const insets = await page.evaluate(() => {
              const notice = document.querySelector(".slow-notice")!;
              const box = notice.getBoundingClientRect();
              if (!box.width || !box.height) throw new Error("Missing notice");
              const icon = notice.querySelector("svg")!.getBoundingClientRect();
              const text = document.createRange();
              text.selectNodeContents(notice.querySelector("button")!);
              return [
                icon.left - box.left,
                box.right - text.getBoundingClientRect().right,
              ] as const;
            });
            assert.equal(
              insets[0],
              insets[1],
              `${name}: uneven notice spacing`,
            );
            const waiting = await item.anchor!(page).boundingBox();
            assert.equal(waiting?.y, before.y, `${name}: the notice moved it`);
          }
        }
        if (history) {
          // Retry must read again while the first request is still stuck.
          await page
            .getByRole("button", { name: "Try again", exact: true })
            .click();
          await item.loaded!(page);
          assert.equal(requests, 2);
        }
        release();
        if (history) {
          assert(firstRequest);
          const response = await firstRequest.response();
          assert(response);
          assert.equal(await response.finished(), null);
          await page.clock.runFor(32);
        }
        await item.loaded?.(page);
        await page.clock.runFor(1000);
        await page.waitForTimeout(300);
        if (history) {
          await item.loaded!(page);
          assert.equal(requests, 2, "The late response starts no extra read");
        }
        if (before && item.anchor) {
          const after = await item.anchor(page).boundingBox();
          assert(after, `${name}: anchor is gone after loading`);
          assert(
            Math.abs(after.y - before.y) <= 1 &&
              Math.abs(after.x - before.x) <= 1,
            `${name}: anchor moved from ${JSON.stringify(before)} to ${JSON.stringify(after)}`,
          );
        }
        if (still) assert.deepEqual(await item.still!(page), still, name);
        await page.screenshot({ path: `${output}/${name}-loaded.png` });
        assert.deepEqual(errors, []);
        results.push({ name, passed: true });
      } catch (cause) {
        failures.push({ name, error: String(cause) });
      } finally {
        release();
        await context.close();
      }
    }
  await writeFile(
    `${output}/results.json`,
    JSON.stringify({ results, failures }, null, 2) + "\n",
  );
  assert.deepEqual(failures, []);
  console.log(`Loading states passed: ${results.length} checks.`);
} finally {
  await browser.close();
  await app.close();
  await rm(directory, { recursive: true, force: true });
}
