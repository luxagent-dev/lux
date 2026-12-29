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
const misaligned: string[] = [];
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
    for (const width of [1440, 390, 320]) {
      const page = await browser.newPage({
        viewport: { width, height: width < 640 ? 844 : 900 },
        reducedMotion: "reduce",
        colorScheme: width === 320 ? "light" : "dark",
        hasTouch: width < 640,
      });
      page.setDefaultTimeout(6500);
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
        const offsets = await page
          .locator(".issue-rows .settings-row:not(.settings-row-action)")
          .evaluateAll((rows) =>
            rows.map((row) => {
              const middle = (selector: string) => {
                const r = row.querySelector(selector)!.getBoundingClientRect();
                return (r.top + r.bottom) / 2;
              };
              return (
                middle(".settings-row-label") - middle(".settings-row-value")
              );
            }),
          );
        assert(
          offsets.every((offset) => Math.abs(offset) <= 1),
          label + " has off-center values",
        );
        assert(
          await page.evaluate(
            () =>
              document.documentElement.scrollWidth <= innerWidth &&
              [
                ...document.querySelectorAll(
                  ".issue-rows,.workspace-settings-content",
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
        const geometry = await main
          .locator(".settings-row-action")
          .evaluateAll((rows) => {
            const middle = (rect: DOMRect) => (rect.top + rect.bottom) / 2;
            return rows.map((row) => {
              const box = (selector: string) =>
                row.querySelector(selector)!.getBoundingClientRect();
              const label = box(".settings-row-label");
              const mode = box(".issue-mode");
              const chevron = box(".settings-row-chevron svg");
              const destination = row.querySelector(".issue-destination")!;
              const icon = destination.querySelector(".service-logo");
              const text = document.createRange();
              text.selectNodeContents(destination.lastChild!);
              const y = middle(row.getBoundingClientRect());
              return {
                left: label.left,
                right: chevron.right,
                centers: [
                  middle(text.getBoundingClientRect()),
                  middle(chevron),
                  (label.top + mode.bottom) / 2,
                  ...(icon ? [middle(icon.getBoundingClientRect())] : []),
                ].map((v) => v - y),
                fits:
                  destination.scrollWidth <= destination.clientWidth + 1 &&
                  mode.left === label.left,
              };
            });
          });
        assert.equal(geometry.length, 4);
        for (const row of geometry)
          if (
            row.left !== geometry[0]!.left ||
            row.right !== geometry[0]!.right ||
            !row.fits ||
            row.centers.some((delta) => Math.abs(delta) > 1.5)
          )
            misaligned.push(`${width}px ${JSON.stringify(row)}`);
        if (!personal) {
          await main
            .getByRole("button", { name: /International billing/ })
            .click();
          await main
            .getByText("Billing and subscriptions engineering", { exact: true })
            .waitFor();
          await shot("long-destination");
          await main.getByRole("button", { name: "Issue tracking" }).click();
        }
        if (personal && width === 1440) {
          await main.getByRole("button", { name: /Website/ }).click();
          await main.getByRole("button", { name: "Use this team" }).click();
          await main.getByRole("button", { name: "Save changes" }).click();
          await main.getByText("Changes saved.").waitFor();
          await main.getByRole("button", { name: "Issue tracking" }).click();
          assert.equal(linear.created.length, 0);
        }
        await row.focus();
        await page.keyboard.press("Enter");
        await main.getByRole("heading", { name: "Checkout" }).waitFor();
        const button = main.getByRole("button", { name: "Save changes" });
        assert.equal(await button.count(), 0);
        if (personal) {
          const tracker = main.getByLabel("Issue tracker", { exact: true });
          if (width === 1440) {
            await tracker.selectOption("linear");
            await main.getByLabel("Linear team").selectOption(linear.team.id);
            assert.equal(
              await main.getByLabel("Create issues").inputValue(),
              "manual",
            );
            await main.getByLabel("Create issues").selectOption("high");
            await main.getByText(/1 unlinked finding matched/).waitFor();
            await shot("edits");
            await button.click();
            await main.getByText("Changes saved.").waitFor();
          }
          await main.getByLabel("Create issues").selectOption("all");
          if (width === 390) {
            const section = page.getByLabel("Settings section", {
              exact: true,
            });
            page.once("dialog", (dialog) => void dialog.dismiss());
            await section.selectOption("issue-access");
            assert.equal(await section.inputValue(), "issue-tracking");
            assert.equal(
              await main.getByLabel("Create issues").inputValue(),
              "all",
            );
          }
          await main.getByRole("button", { name: "Discard" }).click();
          assert.equal(
            await main.getByLabel("Create issues").inputValue(),
            "high",
          );
        } else assert.equal(await main.getByRole("combobox").count(), 0);
        await main.getByText("Preview issue contents").click();
        await main
          .getByText(width === 320 ? /No unlinked/ : /Lux finding /)
          .waitFor();
        assert.equal(await button.count(), 0);
        await shot("preview");
        if (personal) {
          await page.goto(app.origin + "/#workspace/issue-access");
          const issueAccess = main.getByLabel("Issue access", { exact: true });
          await issueAccess.waitFor();
          assert.equal(
            await issueAccess.inputValue(),
            width === 1440 ? "read" : "approve",
          );
          if (width === 1440) {
            await issueAccess.selectOption("approve");
            await button.click();
            await main.getByText("Changes saved.").waitFor();
          }
          await shot("mcp");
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
  assert.deepEqual(
    misaligned,
    [],
    "Project labels, provider icons and chevrons should share the row center",
  );
} finally {
  await browser.close();
  await app.close();
  await f.close();
}
