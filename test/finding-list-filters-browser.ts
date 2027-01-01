// Failure cases: Back from a project or a search returns to the old address but
// keeps its filter, and a reload keeps it too; a filter changed by hand, beside
// a finding or not, is lost or shows up on another page of the browser's
// history; filters leak into another tab, workspace or shared queue. In all of
// them someone believes they see every finding while some are hidden, so each
// step compares the rows with what the chips on screen say.
// Uses the production Next server and PostgreSQL. Only sign-in is synthetic.
import { releaseShare, testMatrix, testParts } from "../scripts/test-cases.mjs";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { chromium, type Page } from "playwright";
import { clerkBuildFixture, refuseClerk } from "./clerk-build-fixture.ts";
import { pickInFindingsMenu } from "./findings-page.ts";
import { createHostedHTTPFixture } from "./hosted-http-fixture.ts";
import { performanceDatabase } from "./performance-database.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { PostgresStore, database as appDatabase } from "../src/postgres.ts";

type Seeded = {
  id: string;
  title: string;
  project: string;
  severity: "high" | "low";
  done?: boolean;
  unread?: boolean;
};
type Queue = { projects: Record<string, string>; findings: Seeded[] };

const parts = testParts("test/finding-list-filters-browser.ts");
const database = await performanceDatabase();
process.env.LUX_TEST_DATABASE_URL = database.url;
const browser = await chromium.launch();
let app: Awaited<ReturnType<typeof createHostedHTTPFixture>> | undefined;
try {
  app = await createHostedHTTPFixture((url) => {
    process.env.DATABASE_URL = url;
    return { LUX_RUNTIME: "local" };
  });
  const { origin, pool } = app;
  const { headers, token } = app;
  const user = `user_token_email_${randomUUID()}`;
  const viewer = `user_token_email_${randomUUID()}`;
  const colleague = `clerk:user_token_email_${randomUUID()}`;
  const owner = `clerk:${user}`;
  const call = async (
    as: string,
    method: string,
    path: string,
    body: unknown,
    workspace = "",
  ) => {
    const { cookie } = headers(as);
    const session = {
      origin,
      cookie: workspace ? `${cookie}; lux_workspace=${workspace}` : cookie,
    };
    const { csrf } = await (
      await fetch(`${origin}/api/state`, { headers: session })
    ).json();
    const response = await fetch(`${origin}/api${path}`, {
      method,
      headers: {
        ...session,
        "content-type": "application/json",
        "x-lux-csrf": csrf,
      },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    assert(response.ok, `${path}: ${response.status} ${text}`);
    return JSON.parse(text || "null");
  };
  const company = (
    await call(user, "POST", "/workspaces", { name: "Northwind" })
  ).owner as string;
  await pool.query(
    "INSERT INTO lux_workspace_members(id,owner,actor,role) VALUES($1,$2,$3,'viewer')",
    [randomUUID(), company, `clerk:${viewer}`],
  );

  // More findings with "cart" than the command box lists, in two projects.
  const seed = async (workspace: string, prefix: string): Promise<Queue> => {
    const store = new PostgresStore(workspace);
    const queue: Queue = { projects: {}, findings: [] };
    for (const name of [`${prefix} Shop`, `${prefix} Blog`]) {
      const project = await store.insert(
        "project",
        projectSchema.parse({ name, origin: "https://shop.example" }),
      );
      queue.projects[name] = project.id;
      const agent = await store.insert(
        "agent",
        agentSchema.parse({ projectId: project.id, name: "Checkout" }),
      );
      const now = new Date().toISOString();
      const run = { id: randomUUID(), agentId: agent.id };
      const put = (kind: string, record: { id: string }) =>
        pool.query(
          "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,$2,$3,$4)",
          [workspace, kind, record.id, JSON.stringify(record)],
        );
      await put("run", {
        ...run,
        state: "completed",
        createdAt: now,
        completedAt: now,
        snapshot: { agent, project },
      } as { id: string });
      for (const [index, what] of [
        "cart is empty",
        "cart total is wrong",
        "cart loses a coupon",
        "cart was slow",
        "page is blank",
      ].entries()) {
        const finding: Seeded = {
          id: randomUUID(),
          title: `${name} ${what}`,
          project: name,
          severity: index % 2 ? "low" : "high",
          done: what === "cart was slow",
          unread: index < 2,
        };
        queue.findings.push(finding);
        await put("finding", {
          ...finding,
          projectId: project.id,
          runId: run.id,
          createdAt: now,
          status: "confirmed",
          surface: "https://shop.example/pay",
          expected: "The order is placed.",
          actual: "The order is rejected.",
          steps: "Pay.",
          basis: "Checkout offers to pay.",
          verification: "Reproduced.",
          evidenceIds: [],
          fingerprint: finding.id,
          ...(finding.done ? { queueState: "fixed" } : {}),
          ...(finding.unread ? {} : { readBy: { [user]: now, [viewer]: now } }),
        } as { id: string });
      }
    }
    return queue;
  };
  const queues = {
    personal: await seed(owner, "My"),
    company: await seed(company, "Our"),
    shared: await seed(colleague, "Their"),
  };
  await pool.query(
    "INSERT INTO lux_finding_team_members(owner,user_id,email,role) VALUES($1,$2,'owner@example.test','member')",
    [colleague, user],
  );
  await call(user, "PUT", `/findings/views/${randomUUID()}`, {
    name: "Shop blockers",
    query: { severity: "high", projectId: queues.personal.projects["My Shop"] },
    workspaceOwner: owner,
  });
  const noticed = queues.personal.findings[0]!;
  await pool.query(
    "INSERT INTO lux_finding_notifications(owner,id,recipient_user_id,finding_id,actor_user_id,kind) VALUES($1,$2,$3,$4,$3,'assigned')",
    [owner, randomUUID(), user, noticed.id],
  );

  /** The rows these chips allow. A chip this doesn't know fails the step. */
  const allowed = ({ projects, findings }: Queue, chips: string[]) => {
    let rows = findings.filter(
      ({ done }) =>
        chips.includes("All findings") || !!done === chips.includes("Done"),
    );
    for (const chip of chips)
      if (chip === "All findings" || chip === "Done") continue;
      else if (chip in projects)
        rows = rows.filter(({ project }) => project === chip);
      else if (chip === "High" || chip === "Low")
        rows = rows.filter(({ severity }) => severity === chip.toLowerCase());
      else if (chip === "Unread") rows = rows.filter(({ unread }) => unread);
      else if (/^“.*”$/.test(chip))
        rows = rows.filter(({ title }) => title.includes(chip.slice(1, -1)));
      else assert.fail(`Unknown chip ${chip}`);
    return rows.map(({ title }) => title).sort();
  };

  const clerk = clerkBuildFixture();
  const failures: string[] = [];
  type Visit = [
    label: string,
    as: string,
    workspace: string,
    width: number,
    entries: boolean,
  ];
  const walk = async ([label, as, workspace, width, entries]: Visit) => {
    const at = `${label} ${width}${entries ? "" : ", older browser"}`;
    const mine = workspace ? queues.company : queues.personal;
    const [shop, blog] = Object.keys(mine.projects) as [string, string];
    const context = await browser.newContext({
      viewport: { width, height: 844 },
      reducedMotion: "reduce",
    });
    await context.route(`${clerk.issuer}/**`, refuseClerk);
    if (!entries)
      await context.addInitScript(() =>
        Object.defineProperty(window, "navigation", { value: undefined }),
      );
    await context.addCookies(
      [
        { name: "__client_uat", value: `${Math.floor(Date.now() / 1000)}` },
        { name: "__session", value: token(as) },
        ...(workspace ? [{ name: "lux_workspace", value: workspace }] : []),
      ].map((cookie) => ({ ...cookie, url: origin })),
    );
    const first = await context.newPage();
    const list = first.locator('[data-inbox-ready="true"]');

    /** The list shows these chips, and the rows they allow; and it stays so. */
    const shows = async (
      step: string,
      chips: string[],
      { page = first, queue = mine }: { page?: Page; queue?: Queue } = {},
    ) => {
      const want = JSON.stringify([[...chips].sort(), allowed(queue, chips)]);
      const read = async () =>
        JSON.stringify([
          (
            await page
              .locator(
                '.finding-chips button, .lux-sidebar .sidebar-projects [aria-current="page"] .project-name',
              )
              .evaluateAll((labels: HTMLElement[]) =>
                labels
                  .filter((label) => {
                    // The closed phone drawer still has a layout off screen.
                    const box = label.getBoundingClientRect();
                    return (
                      label.checkVisibility({
                        opacityProperty: true,
                        visibilityProperty: true,
                      }) &&
                      box.width > 0 &&
                      box.height > 0 &&
                      box.right > 0 &&
                      box.left < innerWidth &&
                      box.bottom > 0 &&
                      box.top < innerHeight
                    );
                  })
                  .map((label) => label.innerText),
              )
          )
            .map((text) => text.trim())
            .filter((text) => text && !/^(Clear|Reset)/.test(text))
            .sort(),
          (await page.locator(".finding-list-title a").allInnerTexts())
            .map((text) => text.trim())
            .sort(),
        ]);
      let shown = "";
      const until = Date.now() + 12_000;
      for (let kept = 0; Date.now() < until && kept < 3;) {
        shown = await read().catch(() => "");
        kept = shown === want ? kept + 1 : 0;
        await page.waitForTimeout(100);
      }
      const ok = shown === want;
      console.log(
        `${ok ? "ok  " : "FAIL"} ${at}: ${step} | ${chips.join(", ") || "no chips"}`,
      );
      if (!ok) failures.push(`${at}: ${step}\n  want ${want}\n  got  ${shown}`);
    };
    const go = (hash: string, page = first) =>
      page.evaluate((hash) => {
        window.location.hash = hash;
      }, hash);
    const address = (filters: string) =>
      `findings?workspaceOwner=${encodeURIComponent(workspace || owner)}&${filters}`;
    const usual = "snooze=active&feedStatus=needs_review";
    const openProject = async (name: string) => {
      // At once, since a link works before the page has started. An address
      // set by the test waits: while it starts, Next writes the one the page
      // was opened with again, and older browsers can't tell.
      if (width === 1440)
        return first
          .locator(".lux-sidebar")
          .getByRole("link", { name, exact: true })
          .click();
      await list.waitFor();
      await go(address(`projectId=${mine.projects[name]}&${usual}`));
    };
    const search = async () => {
      if (width === 390) return go(address("search=cart&snooze=all"));
      await first.keyboard.press("ControlOrMeta+k");
      await first.getByPlaceholder("Search Lux", { exact: true }).fill("cart");
      await first.getByText("Show all 8 matches").click();
    };
    const fresh = async (hash = "") => {
      await first.goto("about:blank");
      await first.goto(`${origin}/${hash}`);
    };
    // A viewer can't save what they read, so has no unread findings.
    const hand = workspace
      ? { pick: "Done", chip: "Done", off: "Stop showing done" }
      : { pick: "Unread only", chip: "Unread", off: "Remove unread filter" };
    const change = async (page: Page) => {
      await pickInFindingsMenu(page, hand.pick);
      // Picking a status closes the menu; ticking a box leaves it open.
      if (!workspace) await page.keyboard.press("Escape");
      await page.getByRole("menu").waitFor({ state: "detached" });
    };
    const found = ["All findings", "“cart”"];

    if (entries) {
      const { slug } = (
        await pool.query("SELECT lux_workspace_slug($1) AS slug", [
          workspace || owner,
        ])
      ).rows[0];
      const filtered = `${origin}/${slug}/findings?severity=high&snooze=all`;
      const expired = "q".repeat(43);
      const refused = first.waitForResponse(
        "**/api/findings/team/invites/accept",
      );
      await first.goto(filtered + "&findingInvite=" + expired);
      const response = await refused;
      assert.equal(response.request().postDataJSON().token, expired);
      assert.equal(response.status(), 404);
      await first.waitForURL(filtered);
      await shows("keep filters after an expired invitation", [
        "High",
        "All findings",
      ]);
    }

    // From list to list, and back through all of them.
    await fresh();
    await shows("open the app", []);
    await openProject(shop);
    await shows("open a project", [shop]);
    if (width === 1440 && entries) {
      const projects = first.getByRole("button", {
        name: "Projects",
        exact: true,
      });
      await projects.click();
      assert.equal(await projects.getAttribute("aria-expanded"), "false");
      await shows("fold Projects", [shop]);
      await projects.click();
      assert.equal(await projects.getAttribute("aria-expanded"), "true");
      await shows("expand Projects", [shop]);
      await first.keyboard.press("[");
      await first.locator('.lux-sidebar[data-state="collapsed"]').waitFor();
      await shows("fold the sidebar", [shop]);
      await first.keyboard.press("[");
      await first.locator('.lux-sidebar[data-state="expanded"]').waitFor();
      await shows("expand the sidebar", [shop]);
    }
    await openProject(blog);
    await shows("open another project", [blog]);
    await search();
    await shows("open a search", found);
    const copied = new URL(first.url());
    assert.equal(copied.hash, "#?search=cart");
    assert.equal(copied.search, "?snooze=all");
    if (entries) {
      const tab = await context.newPage();
      await tab.addInitScript(() => {
        new MutationObserver(() => {
          if (
            [
              ...document.querySelectorAll<HTMLElement>(
                ".finding-list-title a",
              ),
            ].some(
              (row) =>
                row.getClientRects().length &&
                row.textContent?.includes("page is blank"),
            )
          )
            document.documentElement.dataset.unfiltered = "true";
        }).observe(document, {
          subtree: true,
          childList: true,
          attributes: true,
          attributeFilter: ["class", "data-elsewhere"],
        });
      });
      await tab.goto(copied.href);
      await shows("a copied search", found, { page: tab });
      assert.equal(
        await tab.locator("html").getAttribute("data-unfiltered"),
        null,
      );

      // A session refresh redirects twice and returns to the same address.
      // The browser keeps the fragment.
      const target = origin + copied.pathname + copied.search;
      const hops: string[] = [];
      const refresh = createServer((req, res) => {
        hops.push(req.url!);
        res.writeHead(302, { Location: target }).end();
      });
      refresh.listen(0, "127.0.0.1");
      await once(refresh, "listening");
      try {
        const address = refresh.address();
        assert.ok(address && typeof address !== "string");
        await tab.route(
          target,
          (route) =>
            route.fulfill({
              status: 307,
              headers: {
                location: "http://127.0.0.1:" + address.port + "/refresh",
              },
            }),
          { times: 1 },
        );
        await tab.reload();
        await shows("a session refresh", found, { page: tab });
        assert.deepEqual(hops, ["/refresh"]);
        assert.equal(tab.url(), copied.href);
        assert.equal(
          await tab.locator("html").getAttribute("data-unfiltered"),
          null,
        );
      } finally {
        refresh.close();
      }
      await tab.goto(target + "&search=coupon");
      await shows("an old search link", ["All findings", "“coupon”"], {
        page: tab,
      });
      assert.equal(tab.url(), target + "#?search=coupon");
      await tab.goBack();
      await shows("Back past the old link", found, { page: tab });
      assert.equal(tab.url(), copied.href);

      // These entries share the same path and filters. Only the words differ.
      const coupon = ["All findings", "“coupon”"];
      await go(address("search=coupon&snooze=all"), tab);
      await shows("another search with the same filters", coupon, {
        page: tab,
      });
      assert.equal(tab.url(), target + "#?search=coupon");
      await tab.goBack();
      await shows("Back to cart", found, { page: tab });
      assert.equal(tab.url(), copied.href);
      await tab.goForward();
      await shows("Forward to coupon", coupon, { page: tab });
      assert.equal(tab.url(), target + "#?search=coupon");
      await tab.close();
      await shows("the first tab kept its search", found);
    }
    await first.goBack();
    await shows("Back to the second project", [blog]);
    await first.reload();
    await shows("reload there", [blog]);
    await first.goBack();
    await shows("Back to the first project", [shop]);
    await first.goBack();
    await shows("Back to the start", []);
    await first.reload();
    await shows("reload the start", []);
    await first.goForward();
    await shows("Forward to the first project", [shop]);
    await first.goForward();
    await shows("Forward to the second project", [blog]);
    await first.goForward();
    await shows("Forward to the search", found);

    // Other pages in between.
    await go("runs");
    await list.waitFor({ state: "detached" });
    await first.goBack();
    await shows("Back from Runs", found);
    await first
      .locator(width === 1440 ? ".lux-sidebar" : ".mobile-menu-bar")
      .getByRole("link", { name: "Reviews" })
      .click();
    await list.waitFor({ state: "detached" });
    await first.goBack();
    await shows("Back from Reviews", found);

    // By hand, without a finding open.
    await fresh();
    await shows("open the app again", []);
    await change(first);
    await shows("add a filter", [hand.chip]);
    await first.reload();
    await shows("reload with it", [hand.chip]);
    await openProject(shop);
    await shows("a project replaces it", [shop]);
    await first.goBack();
    await shows("Back to the filter", [hand.chip]);
    await first.getByRole("button", { name: hand.off, exact: true }).click();
    await shows("remove the filter", []);
    await first.goForward();
    await shows("Forward to the project", [shop]);
    await change(first);
    await shows("add one to the project", [shop, hand.chip]);
    await first.goBack();
    await shows("Back does not show it", []);
    await first.goForward();
    await shows("Forward shows it", [shop, hand.chip]);

    // With a finding open, and back from it in each way.
    const open = async (title: string) => {
      await first.getByRole("link", { name: title, exact: true }).click();
      await first.locator("[data-finding-title]").waitFor();
    };
    await fresh();
    await openProject(shop);
    await shows("a project, to open a finding", [shop]);
    await open(`${shop} page is blank`);
    if (width === 1440) await shows("a finding beside it", [shop]);
    await first.keyboard.press("Escape");
    await shows("Escape from the finding", [shop]);
    await open(`${shop} page is blank`);
    await first.reload();
    await first.locator("[data-finding-title]").waitFor();
    if (width === 1440) await shows("reload beside the finding", [shop]);
    await first.goBack();
    await shows("Back from the finding", [shop]);
    if (width === 1440) {
      await open(`${shop} page is blank`);
      await first
        .getByRole("button", { name: `Remove project filter: ${shop}` })
        .click();
      await shows("remove the filter beside a finding", []);
      await first.goBack();
      await shows("Back keeps it removed", []);
      await first.reload();
      await shows("reload keeps it removed", []);
      await open(`${blog} page is blank`);
      await change(first);
      await shows("add a filter beside a finding", [hand.chip]);
      await go("runs");
      await list.waitFor({ state: "detached" });
      await first.goBack();
      await first.locator("[data-finding-title]").waitFor();
      await first.goBack();
      await shows("Back past Runs and the finding keeps it", [hand.chip]);
      await first.reload();
      await shows("reload after both Back steps keeps it", [hand.chip]);
    }

    // The address of a list left behind still names the project whose filter
    // was removed beside a finding. Only the browser's entry tells them apart.
    if (width === 1440 && entries) {
      await fresh();
      await openProject(shop);
      await shows("a project, to change beside a finding", [shop]);
      const firstProject = first.url();
      assert.match(
        new URL(firstProject).pathname,
        /^\/[^/]+\/project\/1\//,
        at,
      );
      await open(`${shop} page is blank`);
      await first
        .getByRole("button", { name: `Remove project filter: ${shop}` })
        .click();
      await shows("remove its filter there", []);
      await openProject(blog);
      await shows("another project after it", [blog]);
      await open(`${blog} page is blank`);
      await first.keyboard.press("Escape");
      await shows("Escape in the other project", [blog]);
      await go("runs");
      await list.waitFor({ state: "detached" });
      for (let step = 0; step < 6; step++) {
        await first.goBack();
        if (first.url() === firstProject) break;
      }
      assert.equal(
        first.url(),
        firstProject,
        `${at}: Back never reached the first project`,
      );
      await shows("Back to the list whose filter was removed", []);
      await first.reload();
      await shows("reload that list", []);
    }

    // Addresses: at the start, typed, without filters, and damaged.
    const high = address(`severity=high&${usual}`);
    await fresh(`#${high}`);
    await shows("start at an address with filters", ["High"]);
    await first.reload();
    await shows("reload it", ["High"]);
    await go(address(`severity=low&${usual}`));
    await shows("type another address", ["Low"]);
    await go("findings");
    await shows("type an address without filters", []);
    await first.goBack();
    await shows("Back to the typed address", ["Low"]);
    await go("findings?severity=nonsense");
    await first
      .getByText("This finding view link has invalid filters")
      .waitFor();
    await first.goBack();
    await shows("Back from a damaged address", ["Low"]);
    // A project that can't exist: typed, opened and reloaded.
    for (const id of releaseShare(
      ["", "bad", "9".repeat(5000), "%00%22%3C%2F%F0%9F%90%9B"],
      workspace ? 1 : 0,
    )) {
      const says = async () => {
        await first
          .getByText("This finding view link has invalid filters")
          .waitFor();
        await first.getByRole("button", { name: "Reset view" }).waitFor();
      };
      await go(`findings?projectId=${id}`);
      await says();
      await fresh(`#findings?projectId=${id}`);
      await says();
      await first.reload();
      await says();
    }
    const steps = await first.evaluate(() => window.history.length);
    await first.getByRole("button", { name: "Reset view" }).click();
    await shows("reset a damaged address", []);
    // The address says so too, in the same step of the history.
    assert.doesNotMatch(new URL(first.url()).hash, /projectId/, at);
    assert.equal(await first.evaluate(() => window.history.length), steps, at);
    await first.reload();
    await shows("reload after the reset", []);
    await go(address(`severity=low&${usual}`));
    await shows("an address after damaged ones", ["Low"]);
    await change(first);
    await shows("change it by hand", ["Low", hand.chip]);
    await first.goto("about:blank");
    await first.goto(`${origin}/#${high}`);
    await shows("a new address wins over what the tab remembers", ["High"]);
    await fresh();
    await shows("no address after filters in this tab", []);

    // A second tab starts with a copy of this tab's memory.
    await openProject(shop);
    await shows("a project, to open a second tab", [shop]);
    const [second] = await Promise.all([
      context.waitForEvent("page"),
      first.evaluate(() => void window.open(window.location.href)),
    ]);
    await shows("second tab", [shop], { page: second });
    await change(second);
    await shows("filter in the second tab", [shop, hand.chip], {
      page: second,
    });
    await first.reload();
    await shows("the first tab after it", [shop]);
    await first.goBack();
    await shows("Back in the first tab", []);
    await second.reload();
    await shows("the second tab keeps its own", [shop, hand.chip], {
      page: second,
    });
    await go("findings", second);
    await shows("second tab, no filters", [], { page: second });
    await second.close();

    if (workspace) {
      // A company viewer cannot open another person's personal queue.
      await fresh(
        `#findings?workspaceOwner=${encodeURIComponent(owner)}&projectId=${queues.personal.projects["My Shop"]}&${usual}`,
      );
      await first.getByText("Can't load findings").first().waitFor();
      if (entries) {
        const invitation = await call(
          "user_token_email_" + randomUUID(),
          "POST",
          "/findings/team/invites",
          {
            email: as.slice("user_token_email_".length) + "@example.test",
            role: "member",
          },
        );
        const code = new URL(invitation.inviteUrl).searchParams.get("token")!;
        const row = mine.findings[0]!;
        const { slug, number } = (
          await pool.query(
            "SELECT lux_workspace_slug(owner) AS slug, data->>'code' AS number FROM lux_records WHERE owner=$1 AND kind='finding' AND id=$2",
            [workspace, row.id],
          )
        ).rows[0];
        const destination = `${origin}/${slug}/finding/${number}/our-shop-cart-is-empty`;
        const accept = "**/api/findings/team/invites/accept";
        let release!: () => void;
        const held = new Promise<void>((resolve) => {
          release = resolve;
        });
        await first.route(accept, async (route) => {
          await held;
          await route.continue();
        });
        try {
          const joined = first.waitForResponse(accept);
          await first.goto(`${origin}/${slug}/findings?findingInvite=${code}`);
          await first.getByText("Joining the findings queue").first().waitFor();
          await first
            .locator(".finding-list-title a", { hasText: row.title })
            .click();
          await first.waitForURL(destination);
          release();
          assert.equal((await joined).status(), 200);
          await first.getByText("You joined the finding queue.").waitFor();
          assert.equal(first.url(), destination);
          assert.equal(
            (await context.cookies()).find(
              (cookie) => cookie.name === "lux_workspace",
            )?.value,
            company,
          );
        } finally {
          release();
          await first.unroute(accept);
        }
      }
    } else {
      await fresh();
      await shows("before a saved view", []);
      await pickInFindingsMenu(first, "Saved views");
      await first
        .getByRole("button", { name: "Shop blockers", exact: true })
        .click();
      await shows("a saved view", ["All findings", shop, "High"]);
      await first.reload();
      await shows("reload the saved view", ["All findings", shop, "High"]);

      await pickInFindingsMenu(first, "Notifications");
      await first
        .getByRole("dialog")
        .getByRole("button", { name: noticed.title })
        .click();
      await first.locator("[data-finding-title]").waitFor();
      await first.getByRole("dialog").waitFor({ state: "detached" });
      noticed.unread = false;
      await first.goBack();
      await shows("Back from a notification", ["All findings", shop, "High"]);

      // Another queue, then another workspace.
      const openShared = async () => {
        await first.getByRole("button", { name: /^Filter and view/ }).click();
        await first
          .getByRole("menuitem", { name: /^Findings of/ })
          .press("Enter");
        await first
          .getByRole("menuitemradio")
          .filter({ hasNotText: "Personal" })
          .last()
          .press("Enter");
        await first.keyboard.press("Escape");
        await first.keyboard.press("Escape");
      };
      await openShared();
      await shows("a shared queue", [], { queue: queues.shared });
      await first.reload();
      await shows("reload the shared queue", [], { queue: queues.shared });
      // A project link without an owner names a project of this workspace.
      await go(`findings?projectId=${mine.projects[shop]}&${usual}`);
      await shows("a project link from the shared queue", [shop]);
      await first.reload();
      await shows("reload that project", [shop]);
      await openShared();
      await shows("the shared queue again", [], { queue: queues.shared });
      await fresh(`#findings?projectId=${mine.projects[shop]}&${usual}`);
      await shows("open a project link after it", [shop]);

      if (width === 1440) {
        await fresh();
        await list.waitFor();
        await go(address(`severity=high&search=cart&${usual}`));
        await shows("a filter, to switch workspace", ["High", "“cart”"]);
        const switchTo = async (name: RegExp) => {
          await first.locator(".lux-sidebar .workspace-switcher").click();
          await first
            .getByRole("menuitem", { name: "Switch workspace" })
            .click();
          await first.getByRole("menuitemradio", { name }).click();
        };
        await switchTo(/^Northwind/);
        await shows("the other workspace", [], { queue: queues.company });
        await first.reload();
        await shows("reload the other workspace", [], {
          queue: queues.company,
        });
        await first.goBack();
        await shows("Back to the personal list", []);
        await first.goForward();
        await shows("Forward to the company list", [], {
          queue: queues.company,
        });
        await first.goBack();
        await shows("Back leaves the saved workspace alone", []);
        const home = await context.newPage();
        await home.goto(origin);
        await shows("the saved company in a new tab", [], {
          page: home,
          queue: queues.company,
        });
        await home.close();
        await switchTo(/^Personal/);
        await shows("choose the already open personal workspace", []);

        // History keeps the workspace that owned the project, even after
        // choosing a different default for new tabs.
        await fresh();
        await shows("the saved personal workspace at the root", []);
        await openProject(shop);
        await shows("a project, to switch workspace", [shop]);
        await go("runs");
        await list.waitFor({ state: "detached" });
        await switchTo(/^Northwind/);
        await first
          .locator(".lux-sidebar .workspace-switcher")
          .filter({ hasText: "Northwind" })
          .waitFor();
        await first.goBack();
        await shows("Back to the personal project", [shop]);
        await first.goBack();
        await shows("Back to the personal list before the project", []);
        await first.goForward();
        await shows("Forward to the personal project", [shop]);
        await first.goForward();
        await first.waitForURL("**/northwind/runs");
        await first.getByRole("heading", { name: "Runs", level: 1 }).waitFor();
        await go("findings");
        await shows("the company list after Forward", [], {
          queue: queues.company,
        });

        // A shared queue stays behind in the personal workspace.
        await switchTo(/^Personal/);
        await shows("personal, before a shared queue", []);
        await openShared();
        await shows("a shared queue, to switch workspace", [], {
          queue: queues.shared,
        });
        await switchTo(/^Northwind/);
        await shows("the company's own findings", [], {
          queue: queues.company,
        });
        await first.reload();
        await shows("reload the company's findings", [], {
          queue: queues.company,
        });
        // Another tab may have shown the shared queue last.
        await first.evaluate(
          (queue) => localStorage.setItem("lux-finding-workspace", queue),
          colleague,
        );
        const third = await context.newPage();
        await third.goto(origin);
        await shows("the company in a new tab", [], {
          page: third,
          queue: queues.company,
        });
        await third.close();
        await switchTo(/^Personal/);
        await shows("personal, after a shared queue", []);
      }
    }
    await context.unrouteAll({ behavior: "ignoreErrors" });
    await context.close();
  };
  // One person after the other, since reading a finding changes their list.
  // A release covers each person, width and kind of browser, but not each mix.
  const people: Visit[][] =
    testMatrix() === "release"
      ? [
          [["personal", user, "", 1440, true]],
          [["company viewer", viewer, company, 390, false]],
        ]
      : [
          [
            ["personal", user, "", 1440, true],
            ["personal", user, "", 390, true],
            ["personal", user, "", 1440, false],
          ],
          [
            ["company viewer", viewer, company, 1440, true],
            ["company viewer", viewer, company, 390, true],
            ["company viewer", viewer, company, 390, false],
          ],
        ];
  const [own, shared] = people;
  await Promise.all(
    [
      ...(parts.has("personal") ? [own!] : []),
      ...(parts.has("viewer") ? [shared!] : []),
    ].map(async (visits) => {
      for (const visit of visits) await walk(visit);
    }),
  );
  assert.deepEqual(failures, [], failures.join("\n"));
} finally {
  await browser.close();
  await appDatabase().end();
  await app?.close();
  await database.close();
}
