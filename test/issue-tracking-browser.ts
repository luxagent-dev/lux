// The production dashboard and API run against disposable PostgreSQL.
// Only sign-in and the provider transport are fixtures.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { chromium } from "playwright";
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
    await create("Website");
    const mobile = await create("Mobile app");
    const id = await create("Checkout");
    const finding = randomUUID();
    await f.pool.query(
      "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'finding',$2,$3)",
      [
        owner,
        finding,
        {
          id: finding,
          projectId: id,
          runId: randomUUID(),
          createdAt: new Date().toISOString(),
          title: "Second charge after retry",
          severity: "high",
          status: "confirmed",
          evidenceIds: [],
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
          console.log(url.pathname, result.status, result.data.error);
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
        await shot("projects");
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
          await main.getByRole("button", { name: "Discard" }).click();
          assert.equal(
            await main.getByLabel("Create issues").inputValue(),
            "high",
          );
        } else assert.equal(await main.getByRole("combobox").count(), 0);
        await main.getByText("Preview issue contents").click();
        await main.getByText(/Lux finding /).waitFor();
        assert.equal(await button.count(), 0);
        await shot("preview");
        assert.deepEqual(errors, []);
      } catch (e) {
        console.log(await page.locator("body").innerText(), errors);
        throw e;
      } finally {
        await page.close();
      }
    }
    assert.equal(linear.created.length, 0);
    linear.restore();
  }
} finally {
  await browser.close();
  await app.close();
  await f.close();
}
