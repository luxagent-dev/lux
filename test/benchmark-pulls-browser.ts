import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { Page } from "playwright";
import { refreshFeedback } from "../src/benchmark-feedback.ts";
import { account, adminFixture, openReady } from "./admin-fixture.ts";

// Admin Benchmarks on a real Next production server with PostgreSQL and
// Chromium. Everything is invented. A local server stands in for GitHub, and the
// comments reach the page through Lux's own import.
// Failures, written before the code:
// - A pull request shows twice or not at all under All, or a count doesn't
//   match the rows it opens.
// - Going back loses the filters, the search, the place in the list or focus.
// - A link opens something other than what it names, holds another link, or
//   takes a modified click from the browser.
// - Text from GitHub runs, loads a picture, or links into Lux.
// - A viewer reads saved comments, or an ordinary account is called a person.
const admin = account("Admin");
const viewer = account("Viewer");
const sha = "a1b2c3d".padEnd(40, "0");
const fix = "e4f5a6b".padEnd(40, "0");

type Row = [string, string, string, "open" | "merged" | "closed", string];
const verified: Row[] = [
  [
    "northwind/shop",
    "Keep the discount when a cart item is removed",
    "sam-rivers",
    "open",
    "fix/cart-discount",
  ],
  [
    "northwind/shop",
    "Preserve the address when checkout is retried",
    "sam-rivers",
    "merged",
    "fix/checkout-address",
  ],
  [
    "fieldkit/reader",
    "Keep inline links intact after wrapping",
    "kofi-lane",
    "merged",
    "fix/link-wrap",
  ],
  [
    "atlas-maps/tiles",
    "Load map tiles again after a lost connection",
    "ines-dubois",
    "merged",
    "fix/tile-retry",
  ],
  [
    "lumen/notes",
    "Save a note when the tab closes",
    "tariq-b",
    "merged",
    "fix/save-on-close",
  ],
  [
    "lumen/notes",
    "Keep checked items checked after sync",
    "tariq-b",
    "merged",
    "fix/sync-checks",
  ],
  [
    "fieldkit/reader",
    "Remember the reading position in long articles",
    "kofi-lane",
    "merged",
    "fix/position",
  ],
  [
    "northwind/shop",
    "Count gift cards once in the order total",
    "sam-rivers",
    "merged",
    "fix/gift-cards",
  ],
  [
    "pinecone/calendar",
    "Use the event's time zone in reminders",
    "mara-okoye",
    "merged",
    "fix/reminder-zone",
  ],
  [
    "lumen/notes",
    "Search notes with accented letters",
    "helper-app[bot]",
    "merged",
    "fix/accents",
  ],
];
const rows: Row[] = [
  ...verified,
  [
    "pinecone/calendar",
    "Show leap day birthdays on February 28",
    "mara-okoye",
    "open",
    "fix/leap-day",
  ],
  [
    "pinecone/calendar",
    "Stop repeating events from skipping a week",
    "mara-okoye",
    "closed",
    "fix/repeat-week",
  ],
];
const at = (day: number, hour = 9) =>
  new Date(Date.UTC(2026, 11, day, hour)).toISOString();
const pulls = rows.map(([repository, title, author, state, branch], i) => ({
  repository,
  title,
  author,
  state,
  branch,
  number: 318 - i * 7,
  githubId: 1000 + i,
  opened: at(28 - i),
}));
const [cart] = pulls;
const person = (login: string) => ({ login, type: "User" });
const robot = { login: "review-helper[bot]", type: "Bot" };
const said = (
  id: number,
  user: object,
  body: string,
  hour: number,
  more = {},
) => ({
  id,
  user,
  body,
  author_association: "NONE",
  created_at: at(28, hour),
  updated_at: at(28, hour),
  ...more,
});
const extra = Array.from({ length: 55 }, (_, i) =>
  said(5000 + i, person("kofi-lane"), `Note ${i + 1}`, 20),
);
const discussion = {
  comments: [
    said(
      8001,
      person("kofi-lane"),
      'I saw the same total in checkout. [Steps](/northwind/shop/wiki) <img src=x onerror="window.pwned=1"> ![track](https://example.test/p.png) [bad](javascript:window.pwned=1)',
      13,
    ),
    ...extra,
  ],
  reviews: [
    {
      ...said(
        8101,
        person("ines-dubois"),
        "The total looks right now. Can you add a test with two discounts before we merge?",
        0,
      ),
      state: "CHANGES_REQUESTED",
      submitted_at: at(28, 10),
      commit_id: sha,
    },
    {
      ...said(8102, person("ines-dubois"), "", 0),
      state: "APPROVED",
      submitted_at: at(28, 16),
      commit_id: fix,
    },
  ],
  inline: [
    said(
      8201,
      robot,
      "`recalculate()` runs before the item leaves the cart, so it still sees the old subtotal.",
      11,
      {
        path: "src/cart/discount.ts",
        line: 19,
        original_line: 19,
        side: "RIGHT",
        original_commit_id: sha,
      },
    ),
    said(
      8202,
      person("sam-rivers"),
      "Moved it after the removal and added the test.",
      12,
      {
        path: "src/cart/discount.ts",
        line: 19,
        original_line: 19,
        side: "RIGHT",
        original_commit_id: sha,
        in_reply_to_id: 8201,
        updated_at: at(28, 13),
      },
    ),
  ],
};
const patch = `@@ -16,8 +16,8 @@ export function removeItem(cart: Cart, id: string) {
   const item = cart.items.find((item) => item.id === id);
   if (!item) return cart;
 
-  const discount = recalculate(cart);
-  cart.items = cart.items.filter((other) => other !== item);
+  cart.items = cart.items.filter((other) => other !== item);
+  const discount = recalculate(cart);
 
   return { ...cart, discount };
 }`;
let down = false;
// One pull request has two pages of files, and a push can land between them.
const many = pulls[3]!;
const later = "c7d8e9f".padEnd(40, "0");
let pushed = false;
const manyFiles = () =>
  [
    ...(pushed ? ["src/added.ts"] : []),
    ...Array.from({ length: 21 }, (_, i) => `src/tiles/${i + 10}.ts`),
  ].map((filename) => ({
    filename,
    status: "modified",
    additions: 1,
    deletions: 0,
    patch: "@@ -1 +1,2 @@\n a\n+b",
  }));
const github = createServer((request, response) => {
  const url = new URL(request.url!, "http://127.0.0.1");
  const send = (status: number, body: unknown) => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  };
  const [, name, kind, number, part] =
    /^\/(repos\/[^/]+\/[^/]+|repositories\/\d+)\/(pulls|issues)\/(\d+)(?:\/(\w+))?$/.exec(
      url.pathname,
    ) ?? [];
  const pull = pulls.find((p) => p.number === Number(number));
  if (!name || !pull || down) return send(down ? 502 : 404, {});
  const page = Number(url.searchParams.get("page") ?? 1);
  const first = pull === cart && page === 1;
  if (part === "files" && pull === many)
    return send(200, manyFiles().slice((page - 1) * 20, page * 20));
  if (part === "files")
    return send(
      200,
      first
        ? [
            {
              filename: "src/cart/discount.ts",
              status: "modified",
              additions: 2,
              deletions: 2,
              patch,
            },
          ]
        : [],
    );
  if (part)
    return send(
      200,
      first
        ? kind === "issues"
          ? discussion.comments
          : part === "reviews"
            ? discussion.reviews
            : discussion.inline
        : [],
    );
  send(200, {
    id: pull.githubId,
    number: pull.number,
    state: pull.state === "open" ? "open" : "closed",
    body:
      pull === cart
        ? "Removing an item cleared the coupon even when the cart still qualified.\n\nThe cart now checks the discount against the items that remain."
        : "",
    user: pull.author.endsWith("[bot]")
      ? { login: pull.author, type: "Bot" }
      : person(pull.author),
    created_at: pull.opened,
    updated_at: pull.opened,
    closed_at: pull.state === "open" ? null : pull.opened,
    merged_at: pull.state === "merged" ? pull.opened : null,
    merge_commit_sha: null,
    commits: 2,
    additions: 2,
    deletions: 2,
    changed_files: pull === cart ? 1 : pull === many ? manyFiles().length : 0,
    head: {
      ref: pull.branch,
      sha: pull === many && pushed ? later : fix,
      repo: { full_name: pull.repository },
    },
    base: {
      ref: "main",
      repo: { id: 70, full_name: pull.repository, private: false },
    },
  });
});
await new Promise<void>((resolve) => github.listen(0, "127.0.0.1", resolve));
const githubOrigin = `http://127.0.0.1:${(github.address() as AddressInfo).port}`;

const fixture = await adminFixture("benchmark-pulls", [admin], {
  LUX_TEST_GITHUB_ORIGIN: githubOrigin,
  LUX_OUTCOME_GITHUB_CONNECTION: "",
});
const { pool, origin, check, output, signedIn, errors } = fixture;
// The shared audit also measures parts this page takes from Reviews as they are,
// so this one keeps to what is new: both widths, both themes, no sideways scroll.
const audit = async (page: Page, name: string) => {
  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      await page.evaluate(async () => {
        await new Promise(requestAnimationFrame);
        await Promise.allSettled(
          document.getAnimations().map((fade) => fade.finished),
        );
        // Some controls start to fade a frame later.
        await new Promise((resolve) => setTimeout(resolve, 300));
      });
      await page.screenshot({
        path: `${output}/${name}-${width}-${colorScheme}.png`,
      });
      assert.equal(
        await page.evaluate(
          () => document.documentElement.scrollWidth - innerWidth,
        ),
        0,
        `${name} at ${width}px scrolls sideways`,
      );
      assert(
        await page.evaluate(() =>
          [...document.querySelectorAll(".benchmark-name b")].every(
            (b) =>
              getComputedStyle(b).fontSize ===
              getComputedStyle(b.parentElement!).fontSize,
          ),
        ),
        `${name} at ${width}px sizes a repository name unlike its line`,
      );
    }
  }
};
try {
  await pool.query(
    "INSERT INTO lux_operators(owner,role) VALUES($1,'viewer')",
    [`clerk:${viewer.id}`],
  );
  const owner = `clerk:${admin.id}`;
  const runId = randomUUID(),
    finding = randomUUID();
  await pool.query(
    "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'run',$2,$3)",
    [owner, runId, { id: runId, createdAt: at(27), state: "completed" }],
  );
  await pool.query(
    `INSERT INTO lux_benchmark_runs(run_id,owner,repository,language,effort,usd_micros,check_usd_micros)
     VALUES($1,$2,'northwind/shop','TypeScript','high',3420000,610000)`,
    [runId, owner],
  );
  const ids: string[] = [];
  for (const [i, pull] of pulls.entries()) {
    const saved = await pool.query(
      `INSERT INTO lux_outcome_pulls(owner,repository,number,github_id,context,discovery,fix,state,opened_at,merged_at,updated_at,due_at)
       VALUES('__public_catalog__',$1,$2,$3,'organic','lux','unknown',$4,$5,$6,$5,now()+interval '30 days') RETURNING id`,
      [
        pull.repository,
        pull.number,
        pull.githubId,
        pull.state,
        pull.opened,
        pull.state === "merged" ? pull.opened : null,
      ],
    );
    const result = await pool.query(
      `INSERT INTO lux_benchmark_results(run_id,finding_id,result,pull_id,title,author)
       VALUES($1,$2,$3,$4,$5,$6) RETURNING id::text`,
      [
        i ? null : runId,
        i ? null : finding,
        i ? "unchecked" : "confirmed",
        saved.rows[0].id,
        pull.title,
        pull.author,
      ],
    );
    ids.push(result.rows[0].id);
  }
  // The import reads the cart pull request the way the cron does.
  for (let i = 0; i < 4; i++) {
    await pool.query(
      "UPDATE lux_benchmark_feedback_pulls SET due_at=now()-interval '1 day' WHERE pull_id=(SELECT pull_id FROM lux_benchmark_results WHERE id=$1)",
      [ids[0]],
    );
    await refreshFeedback(pool, Date.now() + 5000, (input, init) => {
      const url = new URL(new Request(input, init).url);
      return fetch(githubOrigin + url.pathname + url.search);
    });
  }

  const page = await signedIn(admin);
  page.setDefaultTimeout(10_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const url = (query: string) => `${origin}/admin/benchmarks${query}`;
  const shown = (on: Page) => on.locator("[data-result]");
  const href = (name: string | RegExp, exact = true) =>
    page.getByRole("link", { name, exact }).first().getAttribute("href");

  await openReady(page, url("?prs"));
  const pills = page
    .getByRole("group", { name: "Benchmarks" })
    .getByRole("button");
  assert.deepEqual(
    (await pills.allTextContents())
      .map((text) => text.replace(/\D+/g, ""))
      .map(Number)
      .slice(0, 3),
    [rows.length, verified.length, rows.length - verified.length],
  );
  assert.equal(await pills.first().getAttribute("aria-pressed"), "true");
  assert.equal(await shown(page).count(), rows.length);
  assert.equal(
    new Set(
      await shown(page).evaluateAll((all) => all.map((a) => a.dataset.result)),
    ).size,
    rows.length,
  );
  check("All comes first and shows every pull request once");

  await page.getByLabel("Search benchmarks").fill("calendar");
  assert.equal(await shown(page).count(), 3);
  await pills.nth(2).click();
  assert.equal(await shown(page).count(), 2);
  await pills.nth(0).click();
  await page.getByLabel("Search benchmarks").fill("");
  for (const [query, count] of [
    ["?prs&status=closed", 1],
    ["?prs&status=open", 2],
    ["?prs&verified&status=open", 1],
    ["?prs&unconfirmed&status=closed", 1],
    ["?unconfirmed", 2],
    ["?prs&repo=pinecone/calendar&status=merged", 1],
  ] as const) {
    await openReady(page, url(query));
    assert.equal(await shown(page).count(), count, query);
  }
  check("search, status and repository filters apply to both sets");

  // Every count on Overview and Projects opens as many rows as it says.
  for (const from of ["", "?projects"]) {
    await openReady(page, url(from || "?"));
    const counted = await page
      .locator('main a[href^="?prs"]')
      .evaluateAll((links) =>
        links
          .map((a) => [a.getAttribute("href")!, a.textContent] as const)
          .filter(([, text]) => /^\d+$/.test(text)),
      );
    assert(counted.length > 3, from);
    for (const [to, text] of counted) {
      await openReady(page, url(to));
      assert.equal(await shown(page).count(), Number(text), to);
    }
  }
  check("every count opens exactly the pull requests it counted");

  await openReady(page, url("?prs"));
  assert.equal(await page.locator("a a").count(), 0);
  const row = page.getByRole("row").filter({ hasText: cart!.title });
  const named = async (name: string) =>
    row.getByRole("link", { name, exact: true }).getAttribute("href");
  assert.equal(
    await named("northwind on GitHub"),
    "https://github.com/northwind",
  );
  assert.equal(
    await named("northwind/shop on GitHub"),
    "https://github.com/northwind/shop",
  );
  assert.equal(
    await named("northwind/shop pull request #318 on GitHub"),
    "https://github.com/northwind/shop/pull/318",
  );
  assert.equal(
    await named("sam-rivers on GitHub"),
    "https://github.com/sam-rivers",
  );
  assert.equal(await named("View run"), `?run=${runId}`);
  assert.equal(
    await href("helper-app[bot] on GitHub"),
    "https://github.com/apps/helper-app",
  );
  // Each link is on top where people press it, and the rest of the row opens Lux.
  const covered = await row.locator("a:not(.benchmark-open)").evaluateAll(
    (links) =>
      links.filter((a) => {
        const box = a.getBoundingClientRect();
        return !a.contains(
          document.elementFromPoint(
            box.x + box.width / 2,
            box.y + box.height / 2,
          ),
        );
      }).length,
  );
  assert.equal(covered, 0);
  const [tab] = await Promise.all([
    page.context().waitForEvent("page"),
    row
      .getByRole("link", { name: cart!.title })
      .click({ modifiers: ["ControlOrMeta"] }),
  ]);
  await tab.waitForURL(/pr=/);
  await tab.close();
  assert.equal(new URL(page.url()).search, "?prs");
  check("list links open what they name, and modified clicks stay native");

  for (const [width, height] of [
    [1440, 620],
    [390, 700],
  ] as const) {
    await page.setViewportSize({ width, height });
    await openReady(page, url("?prs"));
    await page.getByRole("button", { name: "Filter" }).click();
    await page.getByRole("menuitem", { name: /Status/ }).click();
    await page.getByRole("menuitemcheckbox", { name: "Merged" }).click();
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await page.getByLabel("Search benchmarks").fill("e");
    const list = new URL(page.url()).search;
    assert.equal(list, "?prs&q=e&status=merged");
    const target = shown(page).nth(5);
    const id = await target.getAttribute("data-result");
    await target.scrollIntoViewIfNeeded();
    await page.evaluate(() => window.scrollBy(0, 40));
    const top = await page.evaluate(() => Math.round(window.scrollY));
    assert(top > 0);
    const count = await shown(page).count();
    const state = () =>
      page.evaluate(() => ({
        y: Math.round(window.scrollY),
        focus: (document.activeElement as HTMLElement).dataset.result,
        rows: document.querySelectorAll("[data-result]").length,
        search: location.search,
      }));
    await target.click();
    await page.locator(".fix-title").waitFor();
    assert.equal(
      await page.evaluate(() => document.activeElement?.className),
      "fix-title",
    );
    assert.match(page.url(), /q=e/);
    await page.getByRole("tab", { name: "Run" }).click();
    await page.getByRole("link", { name: "Back to PRs" }).click();
    const back = { y: top, focus: id!, rows: count, search: list };
    assert.deepEqual(await state(), back);
    await page.goBack();
    await page.getByRole("tab", { name: "Run", selected: true }).waitFor();
    await page.goBack();
    await page
      .getByRole("tab", { name: /Conversation/, selected: true })
      .waitFor();
    await page.goBack();
    await page.locator(".fix-title").waitFor({ state: "detached" });
    assert.deepEqual(await state(), back);
    await page.goForward();
    await page.locator(".fix-title").waitFor();
    await page.reload();
    await page.locator(".fix-title").waitFor();
    await page.getByRole("link", { name: "Back to PRs" }).click();
    assert.equal((await state()).focus, id);
  }
  check("Back, Forward and Back to PRs keep filters, search, scroll and focus");

  // The list can move again after Back. Forward and Back to PRs return there.
  await openReady(page, url("?prs"));
  await page.evaluate(() => window.scrollTo(0, 60));
  await shown(page).nth(2).click();
  await page.locator(".fix-title").waitFor();
  await page.goBack();
  await page.locator(".fix-title").waitFor({ state: "detached" });
  const lower = await page.evaluate(async () => {
    window.scrollTo(0, document.documentElement.scrollHeight);
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
    return Math.round(window.scrollY);
  });
  assert(lower > 200);
  await page.goForward();
  await page.locator(".fix-title").waitFor();
  await page.getByRole("link", { name: "Back to PRs" }).click();
  await page.locator(".fix-title").waitFor({ state: "detached" });
  assert.equal(await page.evaluate(() => Math.round(window.scrollY)), lower);
  // Another page of Benchmarks scrolls too. That isn't the list's position.
  const left = () =>
    page.evaluate(() => sessionStorage.getItem("lux-benchmark-list"));
  assert.equal(Number(await left()), lower);
  await shown(page).nth(1).click();
  await page.locator(".fix-title").waitFor();
  const kept = await left();
  await openReady(page, url(`?run=${runId}`));
  await page.setViewportSize({ width: 390, height: 300 });
  assert(
    (await page.evaluate(async () => {
      window.scrollTo(0, document.documentElement.scrollHeight);
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
      return window.scrollY;
    })) > 0,
  );
  assert.equal(await left(), kept);
  // The older address of the unconfirmed list is the list too.
  await openReady(page, url("?unconfirmed"));
  const moved = await page.evaluate(async () => {
    window.scrollTo(0, document.documentElement.scrollHeight);
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
    return Math.round(window.scrollY);
  });
  assert(moved > 0);
  assert.equal(Math.round(Number(await left())), moved);
  await page.setViewportSize({ width: 390, height: 700 });
  check("the list returns to where it was last left, also after Forward");

  await page.setViewportSize({ width: 1440, height: 900 });
  const requests: string[] = [];
  page.on("request", (request) => requests.push(request.url()));
  await openReady(page, url(`?prs&pr=${ids[0]}`));
  await page.getByText("Moved it after the removal").waitFor();
  await page.getByText("2 commits").waitFor();
  const notes = page.locator(".fix-note");
  assert.match(
    await notes.nth(0).innerText(),
    /sam-rivers[\s\S]*opened this pull request[\s\S]*cleared the coupon/,
  );
  const order = await notes.allInnerTexts();
  assert(
    order.findIndex((text) => text.includes("recalculate()")) + 1 ===
      order.findIndex((text) => text.includes("Moved it after")),
  );
  assert.equal(await page.getByText("Bot", { exact: true }).count(), 1);
  assert.equal(await page.getByText(/^(Human|Unknown|Automated)$/).count(), 0);
  const github = "https://github.com/northwind/shop";
  for (const [name, to] of [
    ["2 commits", `${github}/pull/318/commits`],
    ["fix/cart-discount", `${github}/tree/fix/cart-discount`],
    ["main", `${github}/tree/main`],
    ["a1b2c3d", `${github}/commit/${sha}`],
    [
      "src/cart/discount.ts · L19",
      `${github}/blob/${sha}/src/cart/discount.ts#L19`,
    ],
    ["review-helper[bot] on GitHub", "https://github.com/apps/review-helper"],
    ["Steps", `${github}/wiki`],
  ] as const)
    assert.equal(await href(name), to, name);
  assert.equal(
    await notes
      .filter({ hasText: "recalculate()" })
      .getByRole("link", { name: /on GitHub$/ })
      .last()
      .getAttribute("href"),
    `${github}/pull/318#discussion_r8201`,
  );
  assert.equal(await page.evaluate(() => "pwned" in window), false);
  assert.equal(
    await page.locator(".fix-note img, a[href^='javascript']").count(),
    0,
  );
  assert(!requests.some((to) => to.includes("example.test")));
  check(
    "the conversation shows real text safely, with exact links and only bots labelled",
  );

  await page.getByRole("button", { name: "Show more comments" }).click();
  await page.getByText("Note 55", { exact: true }).waitFor();
  assert.equal(await page.getByText("Note 1", { exact: true }).count(), 1);
  await page.getByRole("tab", { name: /Files changed/ }).click();
  await page.locator(".fix-line").first().waitFor();
  assert.equal(await page.locator('.fix-line[data-sign="+"]').count(), 2);
  assert.equal(
    await href("src/cart/discount.ts on GitHub"),
    `${github}/blob/${fix}/src/cart/discount.ts`,
  );
  await audit(page, "files");
  await page.getByRole("tab", { name: "Run" }).click();
  assert.equal(await href(runId.slice(0, 8)), `?run=${runId}`);
  assert.equal(await href("View finding"), `/#finding/${finding}`);
  await audit(page, "run");
  await page.getByRole("tab", { name: /Conversation/ }).click();
  await audit(page, "conversation");
  await openReady(page, url("?prs"));
  await audit(page, "list");
  for (const query of ["?", "?projects", "?runs", `?run=${runId}`]) {
    await openReady(page, url(query));
    assert.equal(await page.locator("a a").count(), 0, query);
    await audit(
      page,
      `page-${query.replace(/\W|[a-f0-9]{8}-.*/g, "") || "overview"}`,
    );
  }
  await page.setViewportSize({ width: 320, height: 700 });
  for (const query of [
    "?prs",
    `?prs&pr=${ids[0]}`,
    `?prs&pr=${ids[0]}&tab=files`,
  ]) {
    await openReady(page, url(query));
    // The page is ready before its comments and files arrive.
    if (query.includes("tab=files"))
      await page.locator(".fix-line").first().waitFor();
    else if (query.includes("pr="))
      await page.getByText("Moved it after the removal").waitFor();
    assert.equal(
      await page.evaluate(
        () => document.documentElement.scrollWidth - innerWidth,
      ),
      0,
      query,
    );
  }
  check("files, run facts and every page fit from 320px in both themes");

  // A push between two pages would mix two versions, so the list starts again.
  await page.setViewportSize({ width: 1440, height: 900 });
  await openReady(page, url(`?prs&pr=${ids[3]}&tab=files`));
  const fileCount = (count: number) =>
    page.waitForFunction(
      (count) => document.querySelectorAll(".fix-file").length === count,
      count,
    );
  await fileCount(20);
  pushed = true;
  await page.getByRole("button", { name: "Load more files" }).click();
  await page.getByText("22 files changed").waitFor();
  await fileCount(20);
  const sources = await page
    .locator(".fix-file .benchmark-source")
    .evaluateAll((links) => links.map((link) => link.getAttribute("href")));
  assert.match(sources[0]!, /src\/added\.ts$/);
  assert(sources.every((to) => to!.includes(later)));
  await page.getByRole("button", { name: "Load more files" }).click();
  await fileCount(22);
  check("a push between pages of files starts the list again");

  // A merged branch may be gone, so its name opens the commit it ended on.
  await page.setViewportSize({ width: 1440, height: 900 });
  await openReady(page, url(`?prs&pr=${ids[1]}`));
  await page.getByText("No description provided.").waitFor();
  assert.equal(await href("fix/checkout-address"), `${github}/tree/${fix}`);
  await page.getByText("hasn’t finished reading").waitFor();
  down = true;
  await openReady(page, url(`?prs&pr=${ids[2]}`));
  await page.locator(".benchmark-pull [role=alert]").first().waitFor();
  await page.getByText("GitHub didn't answer").waitFor();
  assert.equal(await page.locator(".fix-title").innerText(), pulls[2]!.title);
  down = false;
  await page.getByRole("button", { name: "Try again" }).click();
  await page.getByText("No description provided.").waitFor();
  check("missing details say so and can be read again");

  const other = await signedIn(viewer);
  await openReady(other, url(`?prs&pr=${ids[0]}`));
  await other
    .getByText("Only owners and admins can read saved comments.")
    .waitFor();
  assert.equal(await other.getByText("Moved it after the removal").count(), 0);
  check("a viewer sees the pull request without its saved comments");
  assert.deepEqual(errors, []);
  console.log(`Screenshots: ${output}`);
} finally {
  await fixture.close();
  github.close();
}
