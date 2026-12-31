// Failures: the page offers to clear a request after an outage, clears without
// asking or after Cancel, or doesn't return to a finding that was never filed.
// The production dashboard and API run against disposable PostgreSQL. Only
// sign-in and the provider transports are fixtures.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { chromium } from "playwright";
import { createLux } from "./local-server.ts";
import { enterpriseFixture } from "./enterprise-fixture.ts";
import { installLinearFixture } from "./linear-fixture.ts";

process.env.LUX_TEST_DATABASE_URL ||= process.env.DATABASE_URL;
const output = "test-results/clear-request";
await mkdir(output, { recursive: true });
const f = await enterpriseFixture("clear-request-browser");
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
const transport = globalThis.fetch;
try {
  const company = (
    await f.call(admin, "/workspaces", "POST", { name: "Fieldwork" })
  ).data.owner as string;
  const invite = await f.call(
    admin,
    "/workspace/invitations",
    "POST",
    { email: operator + "@example.test", role: "operator" },
    company,
  );
  const { token } = invite.data;
  const joined = await f.call(
    operator,
    "/workspace/invitations/accept",
    "POST",
    { token },
  );
  assert.equal(joined.status, 200, JSON.stringify(joined.data));

  for (const workspace of [undefined, company]) {
    const owner = workspace ?? "clerk:" + admin;
    const user = workspace ? operator : admin;
    const linear = await installLinearFixture({ pool: f.pool, owner });
    const linearFetch = globalThis.fetch;
    const api = (path: string, method = "GET", body?: unknown, who = admin) =>
      f.call(who, path, method, body, workspace);
    const created = await api("/projects", "POST", {
      name: "Checkout",
      origin: "https://checkout.example",
    });
    const project = created.data.id as string;
    const [team] = (await api("/issue-tracking/destinations?tracker=linear"))
      .data;
    const saved = await api(`/projects/${project}/issue-tracking`, "PUT", {
      tracker: "linear",
      connection: team.connection,
      destination: team.destination,
      mode: "manual",
      revision: null,
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.data));
    for (const width of [390, 1440]) {
      const finding = randomUUID();
      await f.pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'finding',$2,$3)",
        [
          owner,
          finding,
          {
            id: finding,
            projectId: project,
            runId: randomUUID(),
            createdAt: new Date().toISOString(),
            title: "Second charge after retry",
            severity: "high",
            status: "confirmed",
            evidenceIds: [],
            impact: "A second payment",
            expected: "One charge",
            actual: "Two charges",
            surface: "Checkout",
            steps: "Retry",
            fingerprint: finding,
          },
        ],
      );
      // Linear lost the answer two minutes ago and never made the issue.
      const base = `/projects/${project}/issue`;
      const { preview } = (
        await api(base + "-preview", "POST", { findingId: finding })
      ).data;
      linear.loseNextResponse();
      const lost = await api(base, "POST", { findingId: finding, preview });
      assert.equal(lost.status, 409);
      linear.created.at(-1)!.description = "";
      await f.pool.query(
        "UPDATE lux_linear_creations SET created_at=now()-interval '2 minutes' WHERE finding_id=$1",
        [finding],
      );

      const page = await browser.newPage({
        viewport: { width, height: width < 640 ? 844 : 900 },
        reducedMotion: "reduce",
        colorScheme: "dark",
        hasTouch: width < 640,
      });
      page.setDefaultTimeout(10_000);
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.route("**/api/**", async (route) => {
        const request = route.request(),
          url = new URL(request.url());
        const result = await api(
          url.pathname.slice(4) + url.search,
          request.method(),
          request.postData() ? request.postDataJSON() : undefined,
          user,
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
        await page.evaluate(() => document.fonts.ready.then(() => true));
        assert(
          await page.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth,
          ),
          label + " overflows",
        );
        await page.screenshot({
          path: `${output}/${workspace ? "operator" : "personal"}-${width}-${label}.png`,
        });
      };
      await page.goto(app.origin + "/#finding/" + finding);
      const open = page.getByRole("button", {
        name: "Linear issue",
        exact: true,
      });
      await open.click();
      const dialog = page.getByRole("dialog");
      const check = dialog.getByRole("button", { name: "Check for issue" });
      const cancel = dialog.getByRole("button", { name: "Cancel" });
      const clear = dialog.getByRole("button", { name: "Clear request" });

      globalThis.fetch = async (input, init) => {
        const request = new Request(input, init);
        return new URL(request.url).hostname === "api.linear.app"
          ? new Response("{}", { status: 503 })
          : linearFetch(request);
      };
      await check.click();
      await dialog.getByRole("alert").waitFor();
      globalThis.fetch = linearFetch;
      assert.equal(await clear.count(), 0, "an outage offers it");
      await cancel.waitFor();

      await check.click();
      await clear.waitFor();
      await dialog.getByText(/^Linear has not confirmed this issue/).waitFor();
      assert.equal(await cancel.count(), 0);
      await shot("1-not-found");

      const warning = page.getByRole("alertdialog");
      const pending = async () =>
        (
          await f.pool.query(
            "SELECT FROM lux_linear_creations WHERE finding_id=$1",
            [finding],
          )
        ).rowCount;
      await clear.click();
      await warning.getByText("Clear this request?").waitFor();
      await warning
        .getByText(
          "If Linear did create the issue, filing again makes a duplicate.",
        )
        .waitFor();
      await shot("2-warning");
      await warning.getByRole("button", { name: "Cancel" }).click();
      await warning.waitFor({ state: "detached" });
      assert.equal(await pending(), 1);
      await clear.click();
      await warning.getByRole("button", { name: "Clear request" }).click();

      const create = dialog.getByRole("button", {
        name: "Create Linear issue",
      });
      await create.waitFor();
      await cancel.waitFor();
      assert.equal(await clear.count(), 0);
      assert.equal(await dialog.getByRole("alert").count(), 0);
      assert.equal(await dialog.getByRole("status").count(), 0);
      assert.equal(await dialog.locator(".hint").count(), 0);
      assert.equal(await pending(), 0);
      await shot("3-after");
      await cancel.click();
      await page.reload();
      await open.waitFor();
      assert.equal(await page.getByText("Queue updated").count(), 0);
      await shot("4-finding");

      const count = linear.created.length;
      await open.click();
      await create.click();
      await dialog.getByText(/^Linked to ENG-/).waitFor();
      assert.equal(linear.created.length, count + 1);
      assert.deepEqual(errors, []);
      await page.close();
    }
    linear.restore();
  }
  console.log("Clearing an unconfirmed request passed.");
} finally {
  globalThis.fetch = transport;
  await browser.close();
  await app.close();
  await f.close();
}
