import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { chromium } from "playwright";
import { PostgresStore } from "../src/postgres.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { refuseClerk } from "./clerk-build-fixture.ts";
import { homepageSignIn } from "./homepage-sign-in.ts";
import { performanceNext } from "./performance-next.ts";

// Failure cases: fragments never reach the server; sign-in loses the run or
// query; public anchors redirect; hash-only navigation is missed; an existing
// session loops through sign-in; signed-out visitors can read protected runs.
// Check findings queue invitation returns on phone and desktop.
// Opening a run looks up its readable address more than once.
const output = "test-results/run-link";
await mkdir(output, { recursive: true });
const app = await performanceNext(".");
const browser = await chromium.launch(
  process.platform === "darwin" ? { channel: "chrome" } : {},
);
const results: unknown[] = [];
try {
  const store = new PostgresStore("clerk:user_performance", app.pool);
  const project = await store.insert(
    "project",
    projectSchema.parse({ name: "Run link", origin: "https://example.test" }),
  );
  const agent = await store.insert(
    "agent",
    agentSchema.parse({
      name: "Discord run link",
      task: "Check account access.",
      projectId: project.id,
    }),
  );
  const run = await store.insert("run", {
    agentId: agent.id,
    scheduled: false,
    source: "api",
    model: agent.model,
    snapshot: { agent, project },
    state: "completed",
    phase: "explore",
    verifierSessionIds: [],
    actions: 0,
    deadline: Date.now() + 60000,
    cleanPasses: 0,
    discoveryVersion: 0,
  });
  const width = 1440,
    colorScheme = "dark";
  const context = await browser.newContext({
    viewport: { width, height: 900 },
    colorScheme,
  });
  try {
    // Clerk's external login is not mocked as a successful login. Verify
    // the redirect contract, then use the real server session verifier.
    await context.route(`${app.clerkIssuer}/**`, refuseClerk);
    const page = await context.newPage();
    // A signed-out person who opens an emailed invitation must keep it.
    const invitation = `/?workspaceInvite=${"a".repeat(43)}`;
    for (const suffix of ["", "&tracking=" + "a".repeat(2048)]) {
      await page.goto(app.origin + invitation + suffix);
      const signIn = new URL(page.url());
      assert.equal(signIn.pathname, "/sign-in");
      assert.equal(signIn.searchParams.get("redirect_url"), invitation);
    }
    const queueToken = "aB_-" + "q".repeat(39);
    const queue = "/?findingInvite=" + queueToken;
    for (const size of [390, width]) {
      await page.setViewportSize({ width: size, height: 900 });
      for (const path of [
        "/?findingInvite=short",
        queue.slice(0, -1) + "!",
        queue + "a",
        queue + "&findingInvite=" + queueToken,
      ]) {
        await page.goto(app.origin + path);
        await homepageSignIn(page);
        assert.equal(new URL(page.url()).pathname, "/");
      }
      for (const suffix of ["", "&tracking=" + "a".repeat(2048)]) {
        await page.goto(app.origin + queue + suffix);
        const signIn = new URL(page.url());
        assert.equal(signIn.pathname, "/sign-in");
        assert.equal(signIn.searchParams.get("redirect_url"), queue);
      }
      // Queue settings copies a link that puts #findings inside the return path.
      await page.goto(app.origin + "/finding-invite?token=" + queueToken);
      await page.waitForURL((url) => url.pathname === "/sign-in");
      const copied = new URL(page.url());
      assert.equal(
        copied.searchParams.get("redirect_url"),
        queue + "#findings",
      );
      assert.equal(copied.hash, "");

      // With a direct link, the browser carries the fragment across the redirect.
      await page.goto(app.origin + queue + "#findings");
      const direct = new URL(page.url());
      assert.equal(direct.pathname, "/sign-in");
      assert.equal(direct.searchParams.get("redirect_url"), queue);
      assert.equal(direct.hash, "#findings");
    }
    for (const hash of ["", "#home", "#unknown"]) {
      await page.goto(app.origin + "/" + hash);
      await homepageSignIn(page);
      assert.equal(new URL(page.url()).pathname, "/");
    }
    for (const hash of [
      `#run/${run.id}`,
      `#agent/${agent.id}`,
      "#finding/example",
      "#agents",
      "#runs",
      "#findings",
      "#reviews",
      "#usage",
      "#feed",
    ]) {
      const destination = "/?from=discord" + hash;
      await page.goto(app.origin + destination);
      await page.waitForURL((url) => url.pathname === "/sign-in");
      assert.equal(
        new URL(page.url()).searchParams.get("redirect_url"),
        destination,
      );
    }
    await page.goto(app.origin);
    await homepageSignIn(page);
    // Next writes the opened address again as it starts, which can drop a
    // fragment that came before. test/site-details-browser.ts covers that.
    await page.waitForFunction(() => Object.hasOwn(history, "pushState"));
    await page.evaluate((id) => {
      window.location.hash = `run/${id}`;
    }, run.id);
    await page.waitForURL((url) => url.pathname === "/sign-in");
    const destination = new URL(page.url()).searchParams.get("redirect_url");
    assert.equal(destination, `/#run/${run.id}`);
    assert.equal(
      (await context.request.get(`${app.origin}/api/runs/${run.id}`)).status(),
      401,
    );
    await context.addCookies([
      {
        name: "__session",
        value: app.token,
        url: app.origin,
        httpOnly: true,
        sameSite: "Lax",
      },
      {
        name: "__client_uat",
        value: String(app.issuedAt),
        url: app.origin,
      },
    ]);
    let lookups = 0;
    const lookup = (url: URL) => url.origin === app.origin;
    await page.route(lookup, async (route) => {
      if (route.request().headers()["next-action"]) {
        lookups++;
        // Long enough for everything that asks to do so before the answer.
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      await route.continue();
    });
    await page.goto(app.origin + destination);
    await page
      .getByRole("heading", { name: "Discord run link", exact: true })
      .waitFor();
    await page
      .getByRole("heading", {
        name: "No bugs found",
        exact: true,
      })
      .waitFor();
    const { slug, number } = (
      await app.pool.query(
        "SELECT lux_workspace_slug(owner) AS slug, number FROM lux_page_numbers WHERE owner=$1 AND kind='run' AND id=$2",
        [store.owner, run.id],
      )
    ).rows[0];
    const readable = `${app.origin}/${slug}/run/${number}`;
    await page.waitForURL(readable);
    await page.waitForLoadState("networkidle");
    assert.equal(lookups, 1, "One lookup names the run's address.");
    await page.unroute(lookup);
    await page.reload();
    await page
      .getByRole("heading", { name: "Discord run link", exact: true })
      .waitFor();
    assert.equal(page.url(), readable);
    assert.equal(
      (await context.request.get(`${app.origin}/api/runs/${run.id}`)).status(),
      200,
    );
    await page.screenshot({
      path: `${output}/${width}-${colorScheme}.png`,
      fullPage: true,
    });
    // The server sent the workspace with the page, so nothing reads it again.
    let reads = 0;
    const countReads = (request: { url(): string }) => {
      if (new URL(request.url()).pathname === "/api/state") reads++;
    };
    page.on("request", countReads);
    for (const record of [`run/${run.id}`, `agent/${agent.id}`]) {
      await page.goto("about:blank");
      await page.goto(`${app.origin}/${slug}#${record}`);
      await page
        .getByRole("heading", { name: "Discord run link", exact: true })
        .waitFor();
      await page.waitForLoadState("networkidle");
      assert.equal(reads, 0, `${record} came with the workspace.`);
    }
    for (const name of ["Agents", "Runs"]) {
      await page.goto(`${app.origin}/${slug}/${name.toLowerCase()}`);
      await page.getByRole("heading", { name, exact: true }).waitFor();
      await page.waitForLoadState("networkidle");
      assert.equal(reads, 0, `${name} came with the workspace.`);
    }
    page.off("request", countReads);
    const accept = "**/api/findings/team/invites/accept";
    await page.route(accept, (route) =>
      route.fulfill({
        status: 404,
        json: { error: "Invitation unavailable." },
      }),
    );
    for (const size of [390, width]) {
      await page.setViewportSize({ width: size, height: 900 });
      const request = page.waitForRequest(accept);
      await page.goto(app.origin + queue);
      assert.equal((await request).postDataJSON().token, queueToken);
      await page.getByText("Invitation unavailable.").first().waitFor();
      await page.waitForURL(`${app.origin}/${slug}/findings`);
      assert.equal(page.url(), `${app.origin}/${slug}/findings`);
    }
    // Another page does not load the findings list, unseen, and wait for it.
    const listReads: string[] = [];
    const countListReads = (request: { url(): string }) => {
      const { pathname } = new URL(request.url());
      if (/^\/api\/findings\/(workspaces|notifications)$/.test(pathname))
        listReads.push(pathname);
    };
    // The findings page above may still be reading its list.
    await page.goto("about:blank");
    page.on("request", countListReads);
    await page.goto(`${app.origin}/${slug}/agents`);
    await page.getByRole("heading", { name: "Agents", exact: true }).waitFor();
    await page.waitForLoadState("networkidle");
    assert.deepEqual(listReads, [], "Agents does not load the findings list.");
    page.off("request", countListReads);
    results.push({
      width,
      colorScheme,
      destination,
      returnedToRun: true,
    });
  } finally {
    await context.unrouteAll({ behavior: "ignoreErrors" });
    await context.close();
  }
} finally {
  await writeFile(`${output}/results.json`, JSON.stringify(results, null, 2));
  await browser.close();
  await app.close();
}
