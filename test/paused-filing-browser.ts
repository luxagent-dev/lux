// Failures: the page hides why automatic filing paused, or stops a signed-in
// member from filing by hand; an expired review keeps its old status, or links
// to a pull request that GitHub didn't confirm for this person; a merged or
// closed fix shows an expired review.
// The production dashboard and API run against disposable PostgreSQL. Only
// sign-in and the provider transports are fixtures.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { chromium } from "playwright";
import { deliverProjectIssues } from "../src/issue-dispatch.ts";
import { seal } from "../src/secrets.ts";
import { createLux } from "./local-server.ts";
import { enterpriseFixture } from "./enterprise-fixture.ts";
import { installLinearFixture } from "./linear-fixture.ts";

process.env.LUX_TEST_DATABASE_URL ||= process.env.DATABASE_URL;
const output = "test-results/paused-filing";
await mkdir(output, { recursive: true });
const f = await enterpriseFixture("paused-filing-browser");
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
const transport = globalThis.fetch;
const admin = "user_admin",
  operator = "user_operator",
  session = "sess_company",
  repository = "owner/shop",
  sha = "a".repeat(40);
const daysAgo = (count: number) =>
  new Date(Date.now() - count * 86400000).toISOString();

try {
  const owner = (
    await f.call(admin, "/workspaces", "POST", { name: "Fieldwork" })
  ).data.owner;
  assert(owner);
  const api = (path: string, method = "GET", body?: unknown, user = admin) =>
    f.call(user, path, method, body, owner, undefined, {}, session);
  const invite = await api("/workspace/invitations", "POST", {
    email: operator + "@example.test",
    role: "operator",
  });
  const { token } = invite.data;
  assert.equal(
    (await api("/workspace/invitations/accept", "POST", { token }, operator))
      .status,
    200,
  );
  const linear = await installLinearFixture({ pool: f.pool, owner });
  const save = async (
    kind: string,
    data: Record<string, unknown>,
    id = randomUUID(),
  ) => {
    await f.pool.query(
      "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,$2,$3,$4)",
      [owner, kind, id, { id, ...data }],
    );
    return id;
  };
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
    mode: "all",
    revision: null,
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  const confirm = (title: string, runId = randomUUID()) =>
    save("finding", {
      projectId: project,
      runId,
      createdAt: new Date().toISOString(),
      title,
      severity: "high",
      status: "confirmed",
      evidenceIds: [],
      impact: "A second payment",
      expected: "One charge",
      actual: "Two charges",
      surface: "Checkout",
      steps: "Retry",
      fingerprint: title,
    });
  const publish = async (number: number, more = {}) => {
    const run = {
      state: "completed",
      phase: "explore",
      createdAt: daysAgo(60),
      completedAt: daysAgo(60),
      agentId: randomUUID(),
      snapshot: {
        project: { id: project, name: "Checkout", createdAt: daysAgo(90) },
        agent: { id: randomUUID(), name: "Checkout", maxMinutes: 5 },
      },
      actions: 0,
      verifierSessionIds: [],
      cleanPasses: 0,
      discoveryVersion: 1,
    };
    const source = await save("run", run);
    const finding = await confirm("Totals include a removed item", source);
    await save("run", {
      ...run,
      repair: {
        findingId: finding,
        repository,
        branch: "lux/fix-" + finding,
        revision: 1,
      },
      repairResult: {
        number,
        commit: sha,
        url: `https://github.com/${repository}/pull/${number}`,
        state: "draft",
      },
      ...more,
    });
    return finding;
  };
  // GitHub confirms the first pull request and can't find the second.
  const confirmed = await publish(7),
    unconfirmed = await publish(8);
  // Lux saved one merge. GitHub reports the other, and a closed pull request.
  const settled = [
    [await publish(9, { mergeVerification: "started" }), 9, "Merged"],
    [await publish(10), 10, "Merged"],
    [await publish(11), 11, "Closed"],
  ] as const;
  await f.pool.query("DELETE FROM lux_issue_deliveries");
  await f.pool.query(
    "INSERT INTO lux_github_installations(owner,installation_id,account_login,github_user_id,access_box) VALUES($1,42,'owner',1,$2)",
    [owner, seal("fixture", `${owner}:42:github:access`)],
  );
  const linearTransport = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname !== "api.github.com") return linearTransport(input, init);
    const repo = { full_name: repository };
    if (url.pathname === "/user/installations/42/repositories")
      return Response.json({
        total_count: 1,
        repositories: [{ id: 1, ...repo }],
      });
    if (url.pathname === "/repos/" + repository)
      return Response.json({ ...repo, default_branch: "main" });
    if (url.pathname.endsWith("/pulls")) return Response.json([]);
    const number = Number(url.pathname.match(/\/pulls\/(\d+)$/)?.[1]);
    const done = settled.find((fix) => fix[1] === number);
    if (number === 7 || done)
      return Response.json({
        number,
        id: 700 + number,
        title: "Fix",
        state: done ? "closed" : "open",
        merged: done?.[2] === "Merged",
        created_at: daysAgo(1),
        html_url: `https://github.com/${repository}/pull/${number}`,
        head: { sha, ref: "lux/fix-" + (done ? done[0] : confirmed) },
        base: { ref: "main", repo },
        user: { login: "lux" },
      });
    return Response.json({ message: "Not Found" }, { status: 404 });
  };
  const revision = randomUUID();
  await f.pool.query(
    "INSERT INTO lux_workspace_sso(owner,organization_id,connection_id,revision,required_since) VALUES($1,'org_fixture','ent_fixture',$2,now())",
    [owner, revision],
  );
  for (const user of [admin, operator])
    await f.pool.query(
      `INSERT INTO lux_workspace_identity_checks(owner,actor,session_id,kind,revision,generation,value,checked_until)
       SELECT $1,$2,$3,'sso',$4,COALESCE((SELECT generation FROM lux_workspace_identity_generations WHERE owner=$1 AND actor=$2),0),'verified',now()+interval '1 hour'`,
      [owner, "clerk:" + user, session, revision],
    );
  const skipped = await confirm("Second charge after retry");
  assert.equal(await deliverProjectIssues(1, f.pool), 1);
  assert.equal(linear.created.length, 0);

  for (const [role, user] of [
    ["admin", admin],
    ["operator", operator],
  ] as const)
    for (const width of [390, 1440]) {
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
          path: `${output}/${role}-${width}-${label}.png`,
        });
      };
      await page.goto(app.origin + "/#workspace/issue-tracking");
      await page
        .locator(".workspace-settings-content")
        .getByRole("button", { name: /Checkout/ })
        .click();
      const paused = page.getByText(
        "Automatic filing is paused because this workspace requires single sign-on.",
      );
      await paused.waitFor();
      await paused.scrollIntoViewIfNeeded();
      await shot("settings");

      await page.goto(app.origin + "/#finding/" + skipped);
      await page
        .getByRole("button", { name: "Linear issue", exact: true })
        .click();
      await page
        .getByText(
          "Lux skipped automatic filing. This workspace requires single sign-on.",
        )
        .waitFor();
      assert(
        await page
          .getByRole("button", { name: "Create Linear issue" })
          .isEnabled(),
      );
      await shot("skipped");

      const title = page.getByRole("heading", {
        name: "Review evidence expired",
      });
      const link = page.getByRole("link", { name: "View on GitHub" });
      const alone = page.getByText("Lux can no longer show this review.");
      for (const [finding, number] of [
        [confirmed, 7],
        [unconfirmed, 8],
      ] as const) {
        const searched = page.waitForResponse("**/api/reviews/search");
        await page.goto("about:blank");
        await page.goto(app.origin + "/#finding/" + finding);
        await title.waitFor();
        await searched;
        const check = async (where: string) => {
          await title.scrollIntoViewIfNeeded();
          if (number === 7) {
            await link.waitFor();
            assert.equal(
              await link.getAttribute("href"),
              `https://github.com/${repository}/pull/7`,
            );
            // The page's own link color must not hide the button's label.
            const contrast = await link.evaluate((element) => {
              const canvas = document.createElement("canvas");
              canvas.width = canvas.height = 1;
              const context = canvas.getContext("2d")!;
              const light = (color: string) => {
                context.fillStyle = color;
                context.fillRect(0, 0, 1, 1);
                const [r, g, b] = [
                  ...context.getImageData(0, 0, 1, 1).data,
                ].map((value) => {
                  const part = value / 255;
                  return part <= 0.04045
                    ? part / 12.92
                    : ((part + 0.055) / 1.055) ** 2.4;
                });
                return 0.2126 * r! + 0.7152 * g! + 0.0722 * b! + 0.05;
              };
              const style = getComputedStyle(element);
              const ink = light(style.color);
              const fill = light(style.backgroundColor);
              return Math.max(ink, fill) / Math.min(ink, fill);
            });
            assert(contrast >= 4.5, `${where} button contrast ${contrast}`);
          } else {
            await alone.waitFor();
            assert.equal(await link.count(), 0);
          }
          assert.equal(await page.getByText("Ready for review").count(), 0);
          await shot(`${where}-${number === 7 ? "link" : "alone"}`);
        };
        await check("finding");
        await page.goto(`${app.origin}/reviews/${repository}/pull/${number}`);
        await title.waitFor();
        await check("review");
      }
      for (const [finding, number, state] of settled) {
        const shown = async (where: string) => {
          const pull = page.locator(".pull-reference");
          await pull.getByText(state).waitFor();
          assert.equal(
            await pull.getByRole("link").getAttribute("href"),
            `https://github.com/${repository}/pull/${number}`,
          );
          assert.equal(await title.count(), 0);
          await pull.evaluate((line) =>
            line.scrollIntoView({ block: "center" }),
          );
          await shot(`${where}-${number}-${state.toLowerCase()}`);
        };
        await page.goto("about:blank");
        await page.goto(app.origin + "/#finding/" + finding);
        await shown("finding");
        await page.goto(`${app.origin}/reviews/${repository}/pull/${number}`);
        await shown("review");
      }
      assert.deepEqual(errors, []);
      await page.close();
    }
  console.log("Paused filing and expired reviews passed.");
} finally {
  globalThis.fetch = transport;
  await browser.close();
  await app.close();
  await f.close();
}
