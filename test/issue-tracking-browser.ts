import { selectSetting } from "./settings-page.ts";
// The production dashboard and API run against disposable PostgreSQL.
// Only sign-in and the provider transport are fixtures.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { chromium } from "playwright";
import { PostgresStore } from "../src/postgres.ts";
import { agentSchema } from "../src/domain.ts";
import { createLux } from "./local-server.ts";
import { enterpriseFixture } from "./enterprise-fixture.ts";
import { installLinearFixture } from "./linear-fixture.ts";

process.env.LUX_TEST_DATABASE_URL ||= process.env.DATABASE_URL;
const output = "test-results/issue-tracking";
await mkdir(output, { recursive: true });
const f = await enterpriseFixture("issue-tracking-browser");
const app = await createLux({
  directory: output + "/local",
  port: 0,
  worker: false,
});
process.env.APP_ORIGIN = app.origin;
process.env.LUX_RUNTIME = "local";
const browser = await chromium.launch(
  process.platform === "darwin" ? { channel: "chrome" } : {},
);
const admin = "user_admin",
  operator = "user_operator";

try {
  const company = (
    await f.call(admin, "/workspaces", "POST", { name: "Fieldwork" })
  ).data.owner;
  assert(company);
  const invite = await f.call(
    admin,
    "/workspace/invitations",
    "POST",
    { email: operator + "@example.test", role: "operator" },
    company,
  );
  assert.equal(
    (
      await f.call(operator, "/workspace/invitations/accept", "POST", {
        token: invite.data.token,
      })
    ).status,
    200,
  );
  await f.pool.query(
    "INSERT INTO lux_customer_tokens(id,owner,name,scopes,token_hash,expires_at) VALUES(gen_random_uuid(),$1,'Codex',ARRAY['read','write'],'fixture',now()+interval '1 day')",
    ["clerk:" + admin],
  );
  for (const workspace of [undefined, company]) {
    const owner = workspace || "clerk:" + admin;
    const linear = await installLinearFixture({ pool: f.pool, owner });
    const who = workspace ? operator : admin;
    const personal = !workspace;
    const create = async (name: string) => {
      const result = await f.call(
        admin,
        "/projects",
        "POST",
        { name, origin: "https://" + name.replaceAll(" ", "") + ".example" },
        workspace,
      );
      assert.equal(result.status, 201, JSON.stringify(result.data));
      return result.data.id;
    };
    const billing = await create("International billing and subscriptions");
    const website = await create("Website");
    const mobile = await create("Mobile app");
    const id = await create("Checkout");
    const store = new PostgresStore(owner, f.pool);
    const project = await store.get("project", id);
    const agent = await store.insert(
      "agent",
      agentSchema.parse({
        projectId: id,
        name: "Checkout",
        task: "Check the checkout",
      }),
    );
    const run = await store.insert("run", {
      agentId: agent.id,
      snapshot: { project, agent },
      state: "completed",
      phase: "explore",
      verifierSessionIds: [],
      actions: 0,
      deadline: Date.now(),
      cleanPasses: 0,
      discoveryVersion: 1,
      completedAt: new Date().toISOString(),
    });
    const finding = randomUUID();
    await f.pool.query(
      "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'finding',$2,$3)",
      [
        owner,
        finding,
        {
          id: finding,
          projectId: id,
          runId: run.id,
          createdAt: new Date().toISOString(),
          title: "Second charge after retry",
          severity: "high",
          status: personal ? "confirmed" : "suspected",
          impact: "A second payment",
          suggestedFix: "Remember the request",
          evidenceIds: [],
          expected: "One charge",
          actual: "Two charges",
          surface: "Checkout",
          steps: "Retry",
          fingerprint: "fixture",
        },
      ],
    );
    const team = (
      await f.call(
        admin,
        "/issue-tracking/destinations?tracker=linear",
        "GET",
        undefined,
        workspace,
      )
    ).data[0];
    const save = (project: string, mode: string) =>
      f.call(
        admin,
        "/projects/" + project + "/issue-tracking",
        "PUT",
        {
          tracker: team.tracker,
          connection: team.connection,
          destination: team.destination,
          mode,
          revision: null,
        },
        workspace,
      );
    assert.equal((await save(mobile, "manual")).status, 200);
    assert.equal((await save(billing, "high")).status, 200);
    await f.pool.query(
      "UPDATE lux_issue_routes SET label=$3 WHERE owner=$1 AND project_id=$2",
      [owner, billing, "Billing and subscriptions engineering"],
    );
    if (personal) {
      const old = await f.call(
        admin,
        "/projects/" + website + "/linear",
        "PUT",
        { teamId: linear.team.id },
      );
      assert.equal(old.status, 200);
    }
    if (workspace) assert.equal((await save(id, "high")).status, 200);
    for (const width of [1440, 768, 390, 320]) {
      const page = await browser.newPage({
        viewport: { width, height: width < 640 ? 844 : 900 },
        reducedMotion: "reduce",
        colorScheme: width === 320 ? "light" : "dark",
        hasTouch: width < 640,
      });
      page.setDefaultTimeout(6500);
      if (personal && width === 768)
        await page.addInitScript(() =>
          Object.defineProperty(window, "navigation", { value: undefined }),
        );
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message));
      await page.route("**/api/**", async (route) => {
        const r = route.request(),
          url = new URL(r.url());
        const result = await f.call(
          who,
          url.pathname.slice(4) + url.search,
          r.method(),
          r.postData() ? r.postDataJSON() : undefined,
          workspace,
        );
        if (result.status >= 400)
          errors.push(
            [url.pathname, result.status, result.data.error].join(" "),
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
      const shot = async (label: string) => {
        const aligned = await page
          .locator(".issue-rows .settings-row:not(.settings-row-action)")
          .evaluateAll((rows) =>
            rows.every((row) => {
              const box = (selector: string) =>
                row.querySelector(selector)!.getBoundingClientRect();
              const label = box(".settings-row-label"),
                value = box(".settings-row-value");
              if (value.top >= label.bottom) return value.left === label.left;
              return (
                value.left >= label.right &&
                Math.abs(label.top + label.bottom - value.top - value.bottom) <=
                  2
              );
            }),
          );
        assert(aligned, label + " has misaligned fields");
        const actions = page.locator(".issue-actions");
        if (await actions.count()) {
          const discard = await actions
            .getByRole("button", { name: "Discard" })
            .boundingBox();
          const save = await actions
            .getByRole("button", { name: "Save changes" })
            .boundingBox();
          assert(
            discard &&
              save &&
              discard.y === save.y &&
              discard.x + discard.width <= save.x,
          );
          assert(
            await actions
              .getByRole("button", { name: "Save changes" })
              .evaluate((el) => {
                const r = el.getBoundingClientRect();
                return el.contains(
                  document.elementFromPoint(r.x + r.width / 2, r.bottom - 1),
                );
              }),
            "The bottom bar covers Save changes",
          );
        }
        assert(
          await page.evaluate(
            () =>
              document.documentElement.scrollWidth <= innerWidth &&
              [
                ...document.querySelectorAll(
                  ".issue-rows,.workspace-settings-content,.arc-select-value,.issue-destination,.issue-match",
                ),
              ].every((e) => e.scrollWidth <= e.clientWidth + 1),
          ),
          label + " overflows",
        );
        await page.screenshot({
          path:
            output +
            "/" +
            (personal ? "personal" : "operator") +
            "-" +
            width +
            "-" +
            label +
            ".png",
        });
      };
      try {
        await page.goto(app.origin + "/#workspace/issue-tracking");
        const main = page.locator(".workspace-settings-content");
        const row = main.getByRole("button", { name: /Checkout/ });
        await row.waitFor();
        await page.evaluate(() => document.fonts.ready.then(() => true));
        await shot("projects");
        const navigation = page.getByRole("navigation", {
          name: "Workspace settings",
        });
        if (!personal) {
          for (const name of [
            "Connections",
            "Agent access",
            "Lux API tokens",
            "AI provider keys",
            "Credentials",
            "General",
          ])
            assert.equal(
              await navigation
                .getByRole(width < 900 ? "option" : "link", {
                  name,
                  exact: true,
                })
                .count(),
              0,
              name,
            );
        }
        if (personal && (width === 390 || width === 1440)) {
          const section = (name: string) => selectSetting(page, name);
          await section("General");
          const runs = main.getByRole("spinbutton", {
            name: "Concurrent runs",
          });
          await runs.waitFor();
          await shot("general");
          await runs.fill("0");
          assert.equal(
            await runs.evaluate((el) =>
              (el as HTMLInputElement).checkValidity(),
            ),
            false,
          );
          await main
            .getByRole("button", { name: "Discard", exact: true })
            .click();
          const edit = main
            .locator(".record-row")
            .filter({ hasText: "Checkout" })
            .getByRole("button", { name: "Edit", exact: true });
          await edit.click();
          const field = main
            .getByRole("textbox", { name: /Project name/ })
            .first();
          await field.waitFor();
          await page.reload();
          assert.equal(await field.inputValue(), "Checkout");
          await page.goBack();
          await edit.waitFor();
          const nav = await navigation.elementHandle();
          await section("Connections");
          const linearRow = main.getByRole("group", {
            name: "Linear",
            exact: true,
          });
          await linearRow
            .getByRole("button", { name: "Linear options" })
            .click();
          await page
            .getByRole("menuitem", { name: "Disconnect Linear" })
            .waitFor();
          await page.keyboard.press("Escape");
          assert.ok(
            await nav.evaluate(
              (el) => el.isConnected && el.getBoundingClientRect().height > 0,
            ),
            "keep settings navigation mounted while switching sections",
          );
          await shot("connections");
          if (width === 1440) {
            const paths = await page.evaluateHandle(() => {
              const paths: string[] = [];
              window.open = (url) => {
                paths.push(String(url));
                return null;
              };
              return paths;
            });
            await page.route("**/api/account/webhooks", (route) =>
              route.fulfill({
                json: ["slack", "discord"].map((kind) => ({
                  kind,
                  configured: true,
                  needsReconnect: true,
                  mentionsMe: true,
                })),
              }),
            );
            let connected = false;
            await page.route("**/api/integrations/linear", (route) =>
              route.fulfill({
                json: {
                  connected,
                  syncsStatus: connected,
                  workspace: "Checkout",
                },
              }),
            );
            await section("Agent access");
            await section("Connections");
            for (const service of ["Slack", "Discord"])
              await main
                .getByRole("button", { name: "Reconnect " + service })
                .click();
            const connect = linearRow.getByRole("button", {
              name: "Connect Linear",
              exact: true,
            });
            await connect.click();
            assert.deepEqual(
              (await paths.jsonValue()).map((path) =>
                new URL(path, app.origin).searchParams.get("choice"),
              ),
              ["me", "me", null],
            );
            const resume = async () => {
              const read = page.waitForResponse("**/api/integrations/linear");
              await page.evaluate(() =>
                window.dispatchEvent(new Event("focus")),
              );
              await read;
            };
            await resume();
            await connect.waitFor();
            connected = true;
            await resume();
            await linearRow
              .getByRole("button", { name: "Linear options" })
              .waitFor();
            await paths.dispose();
            await page.unroute("**/api/account/webhooks");
            await page.unroute("**/api/integrations/linear");
          }
          await section("Issue tracking");
          await row.waitFor();
        }

        const geometry = await main
          .locator(".settings-row-action")
          .evaluateAll((rows) => {
            const middle = (rect: DOMRect) => (rect.top + rect.bottom) / 2;
            return rows.map((row) => {
              const box = (selector: string) =>
                row.querySelector(selector)!.getBoundingClientRect();
              const label = box('[data-slot="item-title"]');
              const summary = box('[data-slot="item-description"]');
              const chevron = box(".settings-row-chevron svg");
              const bounds = row.getBoundingClientRect();
              const range = document.createRange();
              range.selectNodeContents(
                row.querySelector('[data-slot="item-title"]')!,
              );
              return {
                left: label.left,
                right: chevron.right,
                centered: Math.abs(middle(chevron) - middle(bounds)) <= 1.5,
                balanced:
                  Math.abs(
                    label.top - bounds.top - (bounds.bottom - summary.bottom),
                  ) <= 1.5,
                stacked:
                  label.left === summary.left &&
                  label.right === summary.right &&
                  label.right < chevron.left &&
                  label.bottom < summary.top &&
                  summary.top - label.bottom < label.top - bounds.top,
                wrapped: range.getClientRects().length > 1,
              };
            });
          });
        assert.equal(geometry.length, 4);
        for (const item of geometry) {
          const context = width + "px " + JSON.stringify(item);
          assert.equal(item.left, geometry[0]!.left, context);
          assert.equal(item.right, geometry[0]!.right, context);
          assert(item.centered && item.balanced && item.stacked, context);
        }
        if (width === 320)
          assert(
            geometry.some((item) => item.wrapped),
            "Exercise a wrapped project title",
          );
        const projects = main.getByRole("group", { name: "Projects" });
        assert.equal(await projects.locator(".service-logo").count(), 0);
        assert(
          await projects
            .getByRole("button", {
              name: "International billing and subscriptions Linear · Automatic",
              exact: true,
            })
            .isVisible(),
        );
        assert(
          await projects
            .getByRole("button", {
              name: "Mobile app Linear · Manual",
              exact: true,
            })
            .isVisible(),
        );
        if (!personal)
          assert(
            await projects
              .getByRole("button", { name: "Website No default", exact: true })
              .isVisible(),
          );
        const field = (name: string) =>
          main.getByRole("combobox", { name, exact: true });
        const radio = (name: string) =>
          main.getByRole("radio", { name: new RegExp("^" + name + "(?: |$)") });
        const choose = async (name: string, option: string) => {
          await field(name).click();
          await page.getByRole("option", { name: option, exact: true }).click();
        };
        if (!personal) {
          const project = main.getByRole("button", {
            name: /International billing/,
          });
          await project.click();
          await main
            .getByText("Billing and subscriptions engineering", { exact: true })
            .waitFor();
          await shot("long-destination");
          await main.getByRole("button", { name: "All projects" }).click();
          await project.and(page.locator(":focus")).waitFor();
        }
        if (personal && width === 1440) {
          const project = main.getByRole("button", { name: /Website/ });
          await project.click();
          const keepTeam = main.getByRole("button", { name: "Use this team" });
          await keepTeam.waitFor();
          await radio("Linear").click();
          assert.equal(await field("Linear team").innerText(), "Engineering");
          assert.equal(await main.getByText("Unsaved changes").count(), 0);
          await keepTeam.click();
          await main.getByRole("button", { name: "Save changes" }).click();
          await main.getByText("Changes saved.").waitFor();
          await main.getByRole("button", { name: "All projects" }).click();
          await project.and(page.locator(":focus")).waitFor();
          assert.equal(linear.created.length, 0);
        }
        await row.focus();
        await page.keyboard.press("Enter");
        await main.getByRole("heading", { name: "Checkout" }).waitFor();
        const button = main.getByRole("button", { name: "Save changes" });
        assert.equal(await button.count(), 0);
        if (personal) {
          if (width === 1440) {
            await radio("None").click();
            assert(await button.isEnabled());
            await main.getByRole("button", { name: "Discard" }).click();
            assert.equal(
              await main.getByRole("radio", { checked: true }).count(),
              0,
            );
            await radio("Linear").focus();
            await page.keyboard.press("Space");
            assert(await radio("Linear").isChecked());
            await choose("Linear team", "Engineering");
            assert(await radio("Manually").isChecked());
            await radio("High and critical").click();
            await main.getByText(/1\sunlinked finding matched/).waitFor();
            await shot("edits");
            await button.click();
            await main.getByText("Changes saved.").waitFor();
          }
          await radio("All confirmed findings").click();
          await shot("unsaved");
          if (width === 390 || width === 768) {
            const section = page.getByRole("navigation", {
              name: "Workspace settings",
            });
            let warned = false;
            page.once("dialog", (dialog) => {
              warned = true;
              void dialog.dismiss();
            });
            await selectSetting(page, "MCP access");
            assert(warned, "Protect unsaved edits when switching sections");
            assert.equal(
              await section
                .getByRole("combobox", { name: "Settings page" })
                .inputValue(),
              "issue-tracking",
            );
            assert(await radio("All confirmed findings").isChecked());
          }
          await main.getByRole("button", { name: "Discard" }).click();
          assert(await radio("High and critical").isChecked());
        } else {
          assert.equal(await main.getByRole("combobox").count(), 0);
          assert.equal(await main.getByRole("radio").count(), 0);
        }
        await main.getByText("Preview issue contents").click();
        await main
          .getByText(width === 320 ? /No unlinked/ : /Lux finding /)
          .waitFor();
        assert.equal(await button.count(), 0);
        await shot("preview");
        if (personal) {
          await page.goto(app.origin + "/#workspace/issue-access");
          const issueAccess = radio(
            width === 1440 ? "Read only" : "Ask each time",
          );
          await issueAccess.waitFor();
          assert(await issueAccess.isChecked());
          const permissions = main.getByRole("region", {
            name: "Agent permissions",
          });
          if (width === 1440) {
            assert.match(
              await permissions.innerText(),
              /Can’t create or link issues/,
            );
            await radio("Ask each time").click();
            await button.click();
            await main.getByText("Changes saved.").waitFor();
          }
          assert.match(
            await permissions.innerText(),
            /Must ask to create or link issues/,
          );
          assert.match(
            await permissions.innerText(),
            /Can’t change issue settings/,
          );
          await shot("mcp");
          if (width === 320) {
            const long = "International billing and subscriptions";
            await choose("Project", long);
            assert.equal(await field("Project").innerText(), long);
            await shot("long-project");
          }
        } else
          assert.equal(
            await page.getByText("MCP access", { exact: true }).count(),
            0,
          );
        if (width !== 320) {
          await page.goto(app.origin + "/#finding/" + finding);
          await page
            .getByRole("button", { name: "Linear issue", exact: true })
            .click();
          const dialog = page.getByRole("dialog");
          await dialog.getByText(/Lux finding /).waitFor();
          await shot("finding");
          if (width === 390) {
            await dialog
              .getByRole("button", { name: "Create Linear issue" })
              .click();
            await dialog.getByText("Linked to ENG-124").waitFor();
          }
        }
        assert.deepEqual(errors, []);
      } catch (e) {
        console.log(await page.locator("body").innerText(), errors);
        throw e;
      } finally {
        await page.close();
      }
    }
    assert.equal(linear.created.length, 1);
    linear.restore();
  }
} finally {
  await browser.close();
  await app.close();
  await f.close();
}
