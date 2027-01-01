// Failures: the homepage scrolls sideways, logs errors, or loses its fonts; a
// link goes nowhere or to the wrong page; the demo console, its list, its menus, or the
// links that open it stop working; the page needs scripts to be read; its
// styles or fonts reach another page, or the product's reach it; a workspace
// link stops leading to sign-in; search engines and link previews lose the
// title, address, structured data, or picture; or an agent that reads the
// homepage can't find llms.txt, or finds one that lacks the facts it needs; or a
// section's address comes back after the page is left for "/"; or the drawing
// behind the headline leaves no picture without WebGL, goes on when nobody can
// see it or motion is off, moves the page, or catches a click; or an old price
// link or an unknown address does not end on a page of the site, or an address
// of the app opens without sign-in.
//
// Sign-in and sign-up share the homepage's look. They fail when a font falls
// back, the page scrolls sideways, a link or the return address is lost, the
// heading moves between the two, the loading form's buttons are empty, a
// blocked Clerk script leaves no message, the black hole is missing while the
// form loads, or the page breaks the UI policy. The black hole of the footer fails if
// it moves offscreen or with reduced motion, covers a link, or loads on another page. The
// footer also fails if its year is not the reader's, or moves the page when it changes.
//
//   bun run build && node test/homepage-browser.ts
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import type { BrowserContextOptions, Locator, Page } from "playwright";
import { testParts } from "../scripts/test-cases.mjs";
import { DEFAULT_TEST } from "../src/test-defaults.ts";
import { checkHomepageLayout, checkPhoneHeader } from "./homepage-layout.ts";
import { checkAccountPage } from "./account-page-audit.ts";
import { startProductionApp } from "./production-app.ts";
import {
  desktop,
  engine,
  launchSiteBrowser,
  outputFor,
  phone,
  TAB,
} from "./site-browser.ts";

const output = outputFor("homepage");
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
await mkdir(output, { recursive: true });
const app = await startProductionApp();
const parts = testParts("test/homepage-browser.ts");
const browser = await launchSiteBrowser({
  still: !["hero", "account", "footer"].some((part) => parts.has(part)),
});
const checks: string[] = [];
const HEADLINE =
  "Lux is an autonomous agent that finds and fixes bugs in your codebase.";

// Where each link must lead. Links to a part of the page start with "#".
const CONNECTION_GUIDES = [
  "slack",
  "github",
  "linear",
  "jira",
  "discord",
  "email",
  "webhooks",
  "coding-agents",
].map((guide) => `https://docs.luxagent.dev/${guide}`);

const LINKS: Record<string, string> = {
  "Get started": "/sign-up",
  "See what Lux finds": "/sign-up",
  "View on GitHub": "https://github.com/luxagent-dev/lux",
  "Use your own key": "/sign-up",
  "Sign in": "/sign-in",
  Docs: "https://docs.luxagent.dev",
  Blog: "/blog",
  Support: "/support",
  Privacy: "/privacy",
  Terms: "/terms",
};

async function homepage(options: BrowserContextOptions, path = "/") {
  const context = await browser.newContext(options);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("response", (response) => {
    if (response.status() >= 400)
      errors.push(`${response.status()} ${response.url()}`);
  });
  await page.goto(app.origin + path);
  await page.waitForLoadState("networkidle");
  return { context, page, errors };
}

try {
  if (parts.has("hero")) {
    // A tiny transition on every element still shows the previous frame after
    // a resize. Read the new geometry in the same task that changed it.
    for (const path of ["/demo", "/sign-in", "/"]) {
      const context = await browser.newContext({ reducedMotion: "reduce" });
      try {
        await context.route(/\/npm\/@clerk\//, (route) => route.abort());
        const page = await context.newPage();
        await page.goto(app.origin + path, { waitUntil: "domcontentloaded" });
        const root = page
          .locator(path === "/demo" ? ".lux-workspace" : ".landing")
          .first();
        const frame = await root.evaluate((container) => {
          const probe = document.createElement("div");
          container.append(probe);
          probe.style.cssText = "position:fixed;top:0;padding:0;color:black";
          const style = getComputedStyle(probe);
          const before = style.top;
          probe.style.cssText =
            "position:fixed;top:20px;padding:12px;color:red";
          const result = [
            before,
            style.top,
            style.paddingLeft,
            style.color,
            probe.getAnimations().length,
          ];
          probe.remove();
          return result;
        });
        assert.deepEqual(
          frame,
          ["0px", "20px", "12px", "rgb(255, 0, 0)", 0],
          path,
        );
      } finally {
        await context.unrouteAll({ behavior: "ignoreErrors" });
        await context.close();
      }
    }
    // The flight behind the headline is decoration: it may stop, fail, or never
    // start, and the headline and the buttons stay where they are.
    await Promise.all(
      Object.entries({ desktop, phone }).map(async ([name, options]) => {
        const where = (page: Page) =>
          page.locator("#top").evaluate((hero) =>
            [hero, ...hero.querySelectorAll("h1, a")].map((part) => {
              const { x, y, width, height } = part.getBoundingClientRect();
              return [x, y, width, height].map(Math.round);
            }),
          );
        const background = (page: Page, state: string) =>
          page.locator(`[data-hero-background="${state}"]`).waitFor();
        const moves = async (page: Page) => {
          const drawn = () =>
            page.evaluate(() => Number(document.body.dataset.heroFrames ?? 0));
          const before = await drawn();
          await page.waitForTimeout(400);
          return (await drawn()) !== before;
        };
        const plays = async (page: Page, wanted: boolean, what: string) => {
          const until = Date.now() + 10_000;
          while ((await moves(page)) !== wanted)
            assert.ok(Date.now() < until, `${name}: ${what}`);
        };
        const context = await browser.newContext(options);
        try {
          const page = await context.newPage();
          // counts the pictures that the hero draws
          await page.addInitScript(() => {
            // A machine without a graphics card is so slow that the hero stands still there, as it
            // should. Every frame counts as one of 60 a second here, to see when it plays.
            const request = window.requestAnimationFrame.bind(window);
            let real = 0;
            let steady = performance.now();
            window.requestAnimationFrame = (run) =>
              request((now) => {
                if (now !== real) steady += 1000 / 60;
                real = now;
                run(steady);
              });
            const gl = WebGL2RenderingContext.prototype;
            const draw = gl.drawArrays;
            let frames = 0;
            gl.drawArrays = function (...how) {
              draw.apply(this, how);
              const { canvas } = this;
              if (
                "closest" in canvas &&
                canvas.closest("[data-hero-background]")
              )
                document.body.dataset.heroFrames = String(++frames);
            };
          });
          await page.goto(app.origin, { waitUntil: "domcontentloaded" });
          await page.evaluate(() => document.fonts.ready.then(() => undefined));
          const first = await where(page);
          await background(page, "drawn");
          assert.deepEqual(await where(page), first, name);
          await plays(page, true, "it plays");
          const floor = (await page
            .locator("[data-hero-background]")
            .boundingBox())!;
          assert.equal(
            await page.evaluate(
              ([x, y]) =>
                !!document
                  .elementFromPoint(x!, y!)
                  ?.closest("[data-hero-background]"),
              [floor.x + floor.width / 2, floor.y + 60],
            ),
            false,
            `${name}: clicks pass through it`,
          );
          await page
            .locator("#pricing")
            .evaluate((part) => part.scrollIntoView({ behavior: "instant" }));
          await plays(page, false, "off screen it stops");
          await page.evaluate(() => window.scrollTo(0, 0));
          await plays(page, true, "and goes on");
          // The browser takes the graphics memory away, and gives it back.
          const lose = await page
            .locator("[data-hero-background] canvas")
            .evaluateHandle((canvas: HTMLCanvasElement) =>
              canvas.getContext("webgl2")!.getExtension("WEBGL_lose_context"),
            );
          await lose.evaluate((memory) => memory!.loseContext());
          await background(page, "plain");
          await page.locator("[data-hero-still]").waitFor();
          assert.deepEqual(await where(page), first, name);
          await lose.evaluate((memory) => memory!.restoreContext());
          await background(page, "drawn");
          assert.equal(await page.locator("[data-hero-still]").count(), 0);

          // The hero starts over with a new canvas, and draws one picture on it.
          const old = await page
            .locator("[data-hero-background] canvas")
            .elementHandle();
          await page.emulateMedia({ reducedMotion: "reduce" });
          await page.waitForFunction((canvas) => !canvas.isConnected, old);
          await background(page, "drawn");
          await plays(page, false, "it stands still with reduced motion");

          const plain = await context.newPage();
          await plain.addInitScript(() => {
            const get = HTMLCanvasElement.prototype.getContext;
            Object.assign(HTMLCanvasElement.prototype, {
              getContext(this: HTMLCanvasElement, kind: string) {
                return kind === "webgl2" ? null : get.call(this, kind);
              },
            });
          });
          await plain.goto(app.origin);
          await plain.locator("[data-hero-still]").waitFor();
          assert.deepEqual(await where(plain), first, name);
        } finally {
          await context.close();
        }
      }),
    );
    checks.push("the drawing behind the headline stops, fails and comes back");
  }

  if (parts.has("page")) {
    for (const [name, options] of Object.entries({ desktop, phone })) {
      const { context, page, errors } = await homepage(options);
      await page.getByRole("heading", { level: 1, name: HEADLINE }).waitFor();
      await page.screenshot({ path: `${output}/${name}.png` });
      if (name === "phone") await checkPhoneHeader(page);
      else
        await page
          .getByRole("navigation", { name: "Primary" })
          .getByRole("link", { name: "Sign in", exact: true })
          .click({ trial: true });
      await checkHomepageLayout(page);
      checks.push(`${name}: fits the screen and loads its three fonts`);

      if (name === "phone") {
        for (const width of [320, 360, 390]) {
          await page.setViewportSize({ width, height: 844 });
          assert.equal(
            await page
              .locator(".bar-box")
              .evaluate((track) => track.scrollWidth - track.clientWidth),
            0,
            `The top bar must fit at ${width} px.`,
          );
        }
      }

      // Scrolling loads the code for each demo further down.
      const product = page.getByRole("region", { name: "Product" });
      await product.scrollIntoViewIfNeeded();
      // Each finding names its state, and all titles start at the same place.
      const rows = product.locator("[data-inbox] > li");
      await rows.getByText("In progress", { exact: true }).first().waitFor({
        state: "attached",
      });
      assert.equal(
        await rows.getByText(/^(Triage|Planned|In progress)$/).count(),
        await rows.count(),
      );
      assert.equal(
        new Set(
          await rows.evaluateAll((all) =>
            all.map((row) =>
              Math.round(
                row.querySelector("[data-row]")!.getBoundingClientRect().x,
              ),
            ),
          ),
        ).size,
        1,
      );
      if (name === "phone") {
        // A long file name must not squeeze the severity squares.
        for (const width of [320, 390]) {
          await page.setViewportSize({ width, height: 844 });
          assert.deepEqual(
            await rows
              .locator(".severity-grid")
              .evaluateAll((all) => [
                ...new Set(
                  all.map((mark) => mark.getBoundingClientRect().width),
                ),
              ]),
            [12],
            `Severity squares must keep their size at ${width} px.`,
          );
        }
      }
      const consoleNav = product.getByRole("navigation", { name: "Console" });
      if (name === "phone") {
        assert.deepEqual(
          await consoleNav.getByRole("button").allTextContents(),
          ["Findings", "Agents", "Reviews", "Runs", "Settings"],
        );
        assert.ok(
          await consoleNav
            .getByRole("button")
            .evaluateAll((buttons) =>
              buttons.every((b) => b.getBoundingClientRect().height >= 44),
            ),
        );
      }
      const search = product.getByRole("button", {
        name: "Search",
        exact: true,
      });
      await search.focus();
      await page.keyboard.press("/");
      const query = product.getByRole("searchbox", {
        name: "Search this workspace",
      });
      await query.waitFor();
      assert.equal(
        await product.locator('[role="search"] [data-row]').count(),
        0,
      );
      await query.fill("Discounts");
      await product.locator('[role="search"] mark').first().waitFor();
      await query.press("Enter");
      const report = product.locator("article").filter({ visible: true });
      await report
        .getByRole("heading", { name: "Discounts vanish at the bank check" })
        .waitFor();
      assert.deepEqual(
        (await report.locator("h3,h4").allTextContents()).slice(1, 7),
        [
          "Impact",
          "Expected",
          "Happened",
          "Steps to reproduce",
          "Root cause",
          "Code",
        ],
      );
      await page.goBack();
      await query.waitFor();
      assert.equal(await query.inputValue(), "Discounts");
      await page.goBack();
      await rows.first().waitFor();
      const mark = rows.first().locator("[data-finding-status]");
      await mark.focus();
      assert.equal(await mark.getAttribute("aria-label"), "In progress");
      assert.equal(
        await mark.evaluate((el) => document.activeElement === el),
        true,
      );
      if (name === "phone") assert.equal(await report.count(), 0);
      const more = product.getByRole("button", { name: "More actions" });
      // A menu gives focus back to its button a moment after it closes. A menu
      // that opens before that loses the focus and closes again.
      const focused = async (button: Locator) =>
        page.waitForFunction(
          (element) => document.activeElement === element,
          await button.elementHandle(),
        );
      if (name === "desktop") {
        // The open finding shows the same marks as its row, and a check that is
        // still to come shows above it while its saved state stays.
        const open = product.locator("article").first();
        const state = product.getByRole("button", { name: /^State: / });
        const shape = (part: Locator) =>
          part.locator("svg").first().innerHTML();
        const wrench = await shape(rows.first());
        assert.equal(await shape(open), wrench);
        assert.equal(await shape(state), wrench);
        await more.click();
        await page.getByRole("menuitem", { name: "Mark fixed" }).click();
        await open.getByText("Checking fix", { exact: true }).waitFor();
        assert.equal(
          await state.getAttribute("aria-label"),
          "State: In progress",
        );
        await focused(more);
        await more.click();
        await page.getByRole("menuitem", { name: "Undo mark fixed" }).click();
        await open.locator("p").first().getByText("In progress").waitFor();
        await focused(more);
      }
      const filter = product
        .getByRole("button", { name: "Filter and view" })
        .last();
      await filter.click();
      const menu = page.getByRole("menu", { name: "Filter and view" });
      await menu.waitFor();
      // Its styles only apply inside the page's root.
      await page.waitForFunction(
        (element) =>
          !!element?.closest(".landing") &&
          getComputedStyle(element).backgroundColor === "rgb(23, 23, 23)",
        await menu.elementHandle(),
      );
      await page.screenshot({ path: `${output}/${name}-menu.png` });
      await page.keyboard.press("Escape");
      if (name === "desktop") {
        await focused(filter);
        await more.click();
        await page.getByRole("menuitem", { name: "Mark fixed" }).click();
        await page
          .getByRole("menu", { name: "More actions" })
          .waitFor({ state: "detached" });
      }
      // The bug and its fix are shown further down. Each one opens in the console.
      for (const title of [
        "People you remove can still see every order",
        "Refuse API keys of removed users",
      ]) {
        await page.getByRole("link", { name: title }).click();
        await product
          .getByRole("heading", { level: 3, name: title })
          .filter({ visible: true })
          .waitFor();
        assert.equal(new URL(page.url()).hash, "#console");
      }
      await product.getByRole("button", { name: "All reviews" }).waitFor();
      if (name === "desktop") {
        await search.hover();
        const tip = await page.waitForFunction(
          (button) => {
            const style = getComputedStyle(button, "::after");
            if (
              button
                .getAnimations({ subtree: true })
                .some((move) => move.playState !== "finished")
            )
              return false;
            return [
              style.content,
              style.visibility,
              style.opacity,
              style.transitionDelay,
            ];
          },
          await search.elementHandle(),
        );
        assert.deepEqual(await tip.jsonValue(), [
          '"Search"',
          "visible",
          "1",
          "0.5s",
        ]);
      }

      checks.push(`${name}: the console, its menus, and links into it work`);
      assert.deepEqual(errors, []);
      await context.close();
    }

    {
      const { context, page } = await homepage(desktop);
      for (const [label, path] of Object.entries(LINKS))
        // The top bar repeats Sign in and Get started.
        assert.deepEqual(
          await page
            .getByRole("link", { name: label, exact: true })
            .evaluateAll((links) => [
              ...new Set(links.map((link) => link.getAttribute("href"))),
            ]),
          [path],
          label,
        );
      // Credits come first and carry the only label.
      assert.deepEqual(
        await page
          .locator("#pricing article")
          .evaluateAll((cards) =>
            cards.map((card) => [
              card.querySelector("h3")!.textContent,
              card.textContent.includes("Recommended"),
            ]),
          ),
        [
          ["Use Lux credits", true],
          ["Use your own AI key", false],
        ],
      );
      for (const words of [
        await page.locator("#pricing").innerText(),
        await (await fetch(`${app.origin}/home.md`)).text(),
      ])
        assert.doesNotMatch(words, /%|percent|markup/i);
      const links = await page
        .locator("a")
        .evaluateAll((all) => all.map((link) => link.getAttribute("href")));
      const outside: string[] = [];
      for (const href of new Set(links)) {
        assert.ok(href && href !== "#", "Every link needs a destination.");
        if (href.startsWith("#"))
          assert.equal(await page.locator(href).count(), 1, `No part ${href}.`);
        else if (new URL(href, app.origin).origin !== app.origin)
          outside.push(href);
        else {
          const response = await fetch(new URL(href, app.origin));
          assert.equal(response.status, 200, href);
        }
      }
      // Another site can be slow or down, so these are compared and not opened.
      assert.deepEqual(outside.sort(), [
        "https://docs.luxagent.dev",
        ...CONNECTION_GUIDES.toSorted(),
        "https://github.com/luxagent-dev/lux",
        "https://github.com/luxagent-dev/lux/blob/main/LICENSE",
      ]);
      // The guides wait for new words, so nothing on the site leads to them.
      assert.deepEqual(
        links.filter((href) => href!.startsWith("/guides")),
        [],
      );
      checks.push(`links: all ${links.length} lead to a real page or part`);

      const meta = (selector: string, name: string) =>
        page.locator(selector).first().getAttribute(name);
      // A search result says what Lux is; a link preview repeats the headline.
      assert.match(await page.title(), /^Lux: Autonomous agent/);
      for (const preview of ['property="og:title"', 'name="twitter:title"'])
        assert.equal(await meta(`meta[${preview}]`, "content"), HEADLINE);
      const description = await meta('meta[name="description"]', "content");
      assert.ok(description && description.length <= 160);
      assert.equal(
        new URL((await meta('link[rel="canonical"]', "href"))!).pathname,
        "/",
      );
      assert.match(
        (await meta('link[rel="alternate"][type="text/plain"]', "href"))!,
        /\/llms\.txt$/,
      );
      assert.equal(await page.locator('meta[name="robots"]').count(), 0);
      const image = (await meta('meta[property="og:image"]', "content"))!;
      // The address is fixed at build time, so only its path is this server's.
      const picture = await fetch(app.origin + new URL(image).pathname);
      assert.equal(picture.headers.get("content-type"), "image/jpeg");
      // Search engines skip an icon that is not square.
      const icon = (await meta('link[rel="icon"]', "href"))!;
      for (const path of [new URL(icon, app.origin).pathname, "/favicon.ico"]) {
        const response = await fetch(app.origin + path);
        assert.equal(response.headers.get("content-type"), "image/png", path);
        const header = Buffer.from(await response.arrayBuffer());
        assert.deepEqual(
          [header.readUInt32BE(16), header.readUInt32BE(20)],
          [96, 96],
          path,
        );
      }
      const data = JSON.parse(
        await page.locator('script[type="application/ld+json"]').innerText(),
      );
      const entries: Record<string, unknown>[] = data["@graph"];
      const entry = (type: string) => {
        const found = entries.find((item) => item["@type"] === type);
        assert.ok(found, `The structured data needs a ${type}.`);
        return found;
      };
      assert.equal(entry("WebSite").name, "Lux");
      assert.equal(entry("SoftwareApplication").description, description);
      const logo = await fetch(
        app.origin + new URL(String(entry("Organization").logo)).pathname,
      );
      assert.equal(logo.headers.get("content-type"), "image/png");
      // Every entry that points at another one finds it.
      const ids = new Set(entries.map((item) => item["@id"]));
      for (const { publisher } of entries as {
        publisher?: { "@id": string };
      }[])
        if (publisher) assert.ok(ids.has(publisher["@id"]));
      checks.push("search: title, address, structured data, and picture");
      await context.close();
    }

    {
      const { context, page } = await homepage({
        ...desktop,
        javaScriptEnabled: false,
      });
      for (const text of [
        HEADLINE,
        "AI writes your code. Lux finds what it broke.",
        "People you remove can still see every order",
        "Refuse API keys of removed users",
        "Use Lux credits",
      ])
        assert.ok(
          (await page.locator("main").innerText())
            .replace(/\s+/g, " ")
            .includes(text),
          text,
        );
      // One story, and nothing left of the old one.
      assert.doesNotMatch(
        await page.locator("body").innerText(),
        /replay|swarm|visual|markup|open source|\bdemo\b/i,
      );
      checks.push("no scripts: the whole page can be read");
      await context.close();
    }

    {
      // The public and account pages share the homepage's look. Nothing else may.
      const context = await browser.newContext(desktop);
      const page = await context.newPage();
      for (const path of ["/demo"]) {
        const response = await page.goto(app.origin + path);
        assert.doesNotMatch(
          (await response!.text()).replace(/<body[\s\S]*/, ""),
          /\.landing|InstrumentSans|LuxDisplay/,
          `${path} must not carry the homepage's styles or fonts.`,
        );
        assert.deepEqual(
          await page.evaluate(() => {
            const root = getComputedStyle(document.documentElement);
            return [
              root.fontSize,
              root.getPropertyValue("--text-xs"),
              root.getPropertyValue("--radius-md"),
            ];
          }),
          ["16px", "12px", "6px"],
          path,
        );
      }
      checks.push("other pages: no homepage styles, fonts, or root size");
      await context.close();
    }
  }

  if (parts.has("account")) {
    // Sign-in and sign-up follow the homepage. Clerk's script is held back, so
    // this sees the card that keeps its place, then the message that replaces it.
    for (const [name, options] of Object.entries({ desktop, phone })) {
      const context = await browser.newContext(options);
      await context.route(/\/npm\/@clerk\//, (route) => route.abort());
      const page = await context.newPage();
      const ahead: string[] = [];
      page.on("request", (request) => {
        if (request.url().includes("_rsc=")) ahead.push(request.url());
      });
      const headings: number[] = [];
      for (const [path, title, other] of [
        ["/sign-up", "Create your account", "Sign in"],
        ["/sign-in", "Sign in to Lux", "Sign up"],
      ] as const) {
        await page.goto(`${app.origin}${path}?redirect_url=%2Fadmin`);
        // Classes written outside app/homepage are never built, so a bar that
        // stands in for a button's text would be there with no width.
        const bars = page.getByRole("status").locator("span:empty");
        await bars.first().waitFor();
        assert.deepEqual(
          await bars.evaluateAll((all) =>
            all.map((bar) => bar.getBoundingClientRect().width > 0),
          ),
          [true, true],
          "Each button that is still loading shows a bar.",
        );
        const heading = page.getByRole("heading", { level: 1, name: title });
        headings.push((await heading.boundingBox())!.y);
        assert.match(
          await heading.evaluate(async (element) => {
            await document.fonts.ready;
            return getComputedStyle(element).fontFamily;
          }),
          /display/i,
        );
        assert.equal(
          await page
            .locator("#content")
            .getByRole("link", { name: other })
            .getAttribute("href"),
          `${path === "/sign-up" ? "/sign-in" : "/sign-up"}?redirect_url=%2Fadmin`,
        );
        assert.deepEqual(
          await page
            .getByRole("navigation", { name: "Footer" })
            .getByRole("link")
            .allInnerTexts(),
          ["Support", "Privacy", "Terms"],
        );
        // The bar and its menu keep the way back too, as an invitation needs it.
        const barLinks = () =>
          page
            .locator("header a")
            .evaluateAll((links) => [
              ...new Set(
                links
                  .map((link) => link.getAttribute("href")!)
                  .filter((href) => href.startsWith("/sign-")),
              ),
            ]);
        assert.deepEqual(await barLinks(), [
          "/sign-in?redirect_url=%2Fadmin",
          "/sign-up?redirect_url=%2Fadmin",
        ]);
        assert.equal(
          await page.locator("canvas").isVisible(),
          name === "desktop",
          "The black hole is for wide screens.",
        );
        for (const width of name === "phone"
          ? [320, 390]
          : [1024, desktop.viewport.width]) {
          await page.setViewportSize({ width, height: 844 });
          assert.equal(
            await page.evaluate(
              () => document.documentElement.scrollWidth > innerWidth,
            ),
            false,
            `${path} must not scroll sideways at ${width} px.`,
          );
          // Its row starts and ends with the form, and all of its words are on one line.
          const row = await page.locator("footer").evaluate((footer) => {
            const box = (node: Node) => {
              const range = document.createRange();
              range.selectNodeContents(node);
              return range.getBoundingClientRect();
            };
            const form = document
              .querySelector("[data-scene-after]")!
              .getBoundingClientRect();
            const words = [...footer.querySelectorAll("p, a")].map(box);
            return {
              left: words[0]!.left - form.left,
              right: words.at(-1)!.right - form.right,
              tops: new Set(words.map((word) => Math.round(word.top))).size,
            };
          });
          assert.ok(Math.abs(row.left) < 1, `${path} at ${width} px`);
          assert.ok(Math.abs(row.right) < 1, `${path} at ${width} px`);
          assert.equal(row.tops, 1, `${path} at ${width} px`);
        }
        await page.setViewportSize(options.viewport);
        const failed = page.getByRole("alert").getByText(/didn’t load/);
        const drawn = page.locator(
          "[data-black-hole=drawn] canvas, [data-black-hole=plain] img",
        );
        const early = await drawn.count();
        // Read second, so a form that arrives in between can't hide a failure.
        if ((await failed.count()) === 0)
          assert.equal(early, 0, "The black hole must wait for the form.");
        // The homepage of a visitor, fetched ahead of time, would show after signing in and not the
        // dashboard.
        await page.waitForLoadState("networkidle");
        assert.deepEqual(ahead, [], `${path} fetches other pages.`);
        await failed.waitFor();
        if (name === "desktop") await drawn.waitFor();
        const { failures } = await checkAccountPage(page, policy);
        assert.deepEqual(failures, [], `${path} on a ${name}`);
        await page.screenshot({ path: `${output}${path}-${name}.png` });
      }
      assert.equal(headings[0], headings[1], "The heading must not move.");
      for (const [asked, kept] of [
        ["/?workspaceInvite=abc", "/?workspaceInvite=abc"],
        ["https://outside.test/", "/"],
        ["//outside.test", "/"],
      ] as const) {
        await page.goto(
          `${app.origin}/sign-up?redirect_url=${encodeURIComponent(asked)}`,
        );
        const links = await page
          .locator('header a[href^="/sign-"], #content a[href^="/sign-"]')
          .evaluateAll((links) =>
            links.map((link) =>
              new URL((link as HTMLAnchorElement).href).searchParams.get(
                "redirect_url",
              ),
            ),
          );
        // Two in the bar, two in its menu, and the form's own.
        assert.ok(links.length >= 5);
        assert.deepEqual([...new Set(links)], [kept], asked);
      }
      checks.push(`${name}: sign-in and sign-up match the homepage`);
      await context.unrouteAll({ behavior: "ignoreErrors" });
      await context.close();
    }

    // Without a graphics card the processor would draw beside the form, and a press of its button
    // would wait. So the form gets the still picture, also when the browser calls that fast.
    // Chrome names the renderer only apart from its ordinary name, and Firefox in that one.
    for (const [ordinary, real, state] of [
      [
        "WebKit WebGL",
        "ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device), SwiftShader)",
        "plain",
      ],
      ["llvmpipe (LLVM 19.1.1, 256 bits)", "", "plain"],
      [
        "WebKit WebGL",
        "ANGLE (Apple, ANGLE Metal Renderer: Apple M2)",
        "drawn",
      ],
    ] as const) {
      const context = await browser.newContext(desktop);
      await context.route(/\/npm\/@clerk\//, (route) => route.abort());
      const page = await context.newPage();
      await page.addInitScript(
        ([ordinary, real]) => {
          const context = HTMLCanvasElement.prototype.getContext as any;
          HTMLCanvasElement.prototype.getContext = function (
            this: HTMLCanvasElement,
            kind: string,
            how: object,
          ) {
            // The machine that runs this may have no graphics card either.
            return context.call(this, kind, {
              ...how,
              failIfMajorPerformanceCaveat: false,
            });
          } as typeof HTMLCanvasElement.prototype.getContext;
          const gl = WebGL2RenderingContext.prototype;
          const read = gl.getParameter;
          const UNMASKED_RENDERER = 0x9246;
          gl.getParameter = function (name) {
            if (name === this.RENDERER) return ordinary;
            return name === UNMASKED_RENDERER ? real : read.call(this, name);
          };
        },
        [ordinary, real] as const,
      );
      await page.goto(`${app.origin}/sign-in`);
      // The black hole waits for the form, or for what says that it didn't load.
      await page
        .getByRole("alert")
        .getByText(/didn’t load/)
        .waitFor();
      await page
        .locator(`[data-black-hole=${state}]`)
        .waitFor({ timeout: 10_000 });
      await context.close();
    }
    checks.push("sign-in: without a graphics card the black hole is a picture");
  }

  if (parts.has("footer")) {
    // The black hole is as wide as the window, and a machine without a graphics
    // card has to draw every pixel of it.
    const low = {
      viewport: { width: 640, height: 400 },
      deviceScaleFactor: 0.5,
    };
    // These checks are about when it plays. Fewer and shorter light rays make a
    // rougher picture in less time.
    const rough = () => {
      const gl = WebGL2RenderingContext.prototype;
      const source = gl.shaderSource;
      gl.shaderSource = function (shader, text) {
        const less = text
          .replace("k < 4;", "k < 1;")
          .replace("i < 150;", "i < 50;");
        source.call(this, shader, less);
      };
    };
    {
      const context = await browser.newContext(low);
      const page = await context.newPage();
      await page.addInitScript(rough);
      // Where most frames are late, the black hole stops on purpose. Every frame counts as one of
      // 60 a second here, so this sees when it plays and not how fast the machine is.
      await page.addInitScript(() => {
        const request = window.requestAnimationFrame.bind(window);
        let real = 0;
        let steady = performance.now();
        performance.now = () => steady;
        window.requestAnimationFrame = (run) =>
          request((now) => {
            // On a busy computer a frame takes 200 ms.
            if (now !== real)
              steady += "busy" in document.body.dataset ? 200 : 1000 / 60;
            real = now;
            run(steady);
          });
        const gl = WebGL2RenderingContext.prototype;
        const draw = gl.drawArrays;
        let draws = 0;
        gl.drawArrays = function (...all) {
          draw.apply(this, all);
          if ((this.canvas as HTMLElement).closest("footer"))
            document.body.dataset.draws = String(++draws);
        };
      });
      await page.goto(app.origin);
      const footer = page.locator("footer.footer");
      const hole = footer.locator("[data-black-hole=drawn] canvas");
      /** Whether it draws within half a second of such frames. */
      const moves = () =>
        page.evaluate(async () => {
          const draws = () => Number(document.body.dataset.draws ?? 0);
          const before = draws();
          for (let frame = 0; frame < 30; frame++)
            await new Promise((done) => requestAnimationFrame(done));
          return draws() !== before;
        });
      const plays = async (wanted: boolean, what: string) => {
        const until = Date.now() + 10_000;
        while ((await moves()) !== wanted) assert.ok(Date.now() < until, what);
      };
      await footer.scrollIntoViewIfNeeded();
      await hole.waitFor();
      await plays(true, "The black hole moves.");
      const first = await hole.screenshot();
      await plays(true, "It goes on.");
      assert.ok(!first.equals(await hole.screenshot()), "Its picture changes.");
      await page.setViewportSize(desktop.viewport);
      await footer.scrollIntoViewIfNeeded();
      const covered = await footer
        .getByRole("navigation")
        .getByRole("link")
        .evaluateAll((links) =>
          links.filter((link) => {
            const { x, y, width, height } = link.getBoundingClientRect();
            const top = document.elementFromPoint(
              x + width / 2,
              y + height / 2,
            );
            return !link.contains(top);
          }),
        );
      assert.equal(covered.length, 0, "The black hole must not cover a link.");
      await page.setViewportSize(low.viewport);
      await footer.scrollIntoViewIfNeeded();
      const place = await footer.boundingBox();

      // It starts over with a new canvas, and draws one picture on it.
      const replaced = async (reducedMotion: "reduce" | "no-preference") => {
        const old = await hole.elementHandle();
        await page.emulateMedia({ reducedMotion });
        await page.waitForFunction((canvas) => !canvas.isConnected, old);
        await hole.waitFor();
      };
      await replaced("reduce");
      await plays(false, "It stands still with reduced motion.");
      assert.equal(await moves(), false);
      assert.deepEqual(await footer.boundingBox(), place);
      await replaced("no-preference");

      // Drawing is the only work it does, so that stops when nobody can see it.
      await plays(true, "It moves again.");
      await page.evaluate(() => window.scrollTo(0, 0));
      await plays(false, "It draws while nobody can see it.");
      assert.equal(await moves(), false);

      // A computer that was busy for a moment must not leave it standing still for good.
      const busy = (is: boolean) =>
        page.evaluate(
          (is) => document.body.toggleAttribute("data-busy", is),
          is,
        );
      await footer.scrollIntoViewIfNeeded();
      await plays(true, "It moves when it is seen again.");
      await busy(true);
      await plays(false, "It stops when most frames are late.");
      await busy(false);
      assert.equal(await moves(), false);
      await page.evaluate(() => window.scrollTo(0, 0));
      // Two frames, so that the page has seen it go.
      await moves();
      await footer.scrollIntoViewIfNeeded();
      await plays(true, "It tries again the next time it is seen.");
      await context.close();
    }
    checks.push("footer: the black hole follows visibility and reduced motion");

    // The pages keep the year of their build. The reader's clock is a minute apart here, on
    // both sides of the New Year after it, in a place where UTC is already in the new year.
    const html = await (await fetch(`${app.origin}/guides`)).text();
    const built = Number(/© (?:<!-- -->)?(\d{4})/.exec(html)?.[1]);
    assert.ok(built, "The footer has a year without scripts.");
    for (const options of [desktop, phone])
      for (const path of ["/", "/guides", "/sign-in"]) {
        const places: number[][] = [];
        for (const [time, year] of [
          [`${built + 1}-01-01T04:59:30Z`, built],
          [`${built + 1}-01-01T05:00:30Z`, built + 1],
        ] as const) {
          const what = `${path} at ${time}, ${options.viewport.width} px`;
          const context = await browser.newContext({
            ...options,
            reducedMotion: "reduce",
            timezoneId: "America/New_York",
          });
          await context.route(/\/npm\/@clerk\//, (route) => route.abort());
          const page = await context.newPage();
          const errors: string[] = [];
          page.on("pageerror", (error) => errors.push(error.message));
          await page.clock.setFixedTime(time);
          await page.goto(app.origin + path, { waitUntil: "networkidle" });
          await page
            .locator("footer")
            .getByText(`© ${year} Lux`, { exact: true })
            .waitFor();
          assert.deepEqual(
            errors.filter((error) => /hydrat|#4(18|2[35])/i.test(error)),
            [],
            what,
          );
          places.push(
            await page.locator("footer").evaluate((footer) =>
              [footer, ...footer.querySelectorAll("p, a")].flatMap((part) => {
                const { left, top, height } = part.getBoundingClientRect();
                return [left, top + scrollY, height];
              }),
            ),
          );
          await context.close();
        }
        // One digit can be a part of a pixel wider than another.
        assert.ok(
          places[0]!.every((at, i) => Math.abs(at - places[1]![i]!) < 1),
          `${path} at ${options.viewport.width} px: the year moves the footer.`,
        );
      }
    checks.push("footer: the year is the reader's on both sides of New Year");

    {
      // A busy browser tells the page in one go that a part was off the screen and is on it now.
      // Every report is like that here, and each part still has to start.
      const context = await browser.newContext({
        ...desktop,
        deviceScaleFactor: 0.5,
      });
      const page = await context.newPage();
      await page.addInitScript(rough);
      await page.addInitScript(() => {
        const Watch = window.IntersectionObserver;
        window.IntersectionObserver = class extends Watch {
          constructor(
            report: IntersectionObserverCallback,
            options?: IntersectionObserverInit,
          ) {
            super((entries, watch) => {
              const before = Object.create(entries[0]!, {
                target: { value: entries[0]!.target },
                isIntersecting: { value: false },
                intersectionRatio: { value: 0 },
              }) as IntersectionObserverEntry;
              report([before, ...entries], watch);
            }, options);
          }
        };
        const gl = WebGL2RenderingContext.prototype;
        const draw = gl.drawArrays;
        gl.drawArrays = function (...all) {
          draw.apply(this, all);
          const place = (this.canvas as HTMLElement).closest("footer, #top")!;
          const { dataset } = place as HTMLElement;
          dataset.draws = String(Number(dataset.draws ?? 0) + 1);
        };
      });
      await page.goto(app.origin);
      const starts = (what: string, draws: number) =>
        page
          .waitForFunction(
            ([what, draws]) =>
              Number(
                document.querySelector<HTMLElement>(what)?.dataset.draws ?? 0,
              ) > draws,
            [what, draws] as const,
            { timeout: 10_000 },
          )
          .catch(() => assert.fail(`${what} stands still.`));
      // Its first picture takes one step or two, and it goes on after that.
      await starts("#top", 2);
      const product = page.getByRole("region", { name: "Product" });
      await product.scrollIntoViewIfNeeded();
      await product.getByRole("button", { name: "More actions" }).click();
      await page.getByRole("menuitem", { name: "Mark fixed" }).waitFor();
      await page.keyboard.press("Escape");
      // It gives the focus back when it closes, which can scroll the page.
      await page.getByRole("menu").waitFor({ state: "detached" });
      const word = page.locator("#faq [data-room]").first();
      const name = await word.evaluate((room) => {
        room.scrollIntoView({ block: "center", behavior: "instant" });
        return room.parentElement!.firstElementChild!.textContent;
      });
      await page.waitForFunction(
        ([room, name]) =>
          (room as Element).parentElement!.firstElementChild!.textContent !==
          name,
        [await word.elementHandle(), name] as const,
        { timeout: 10_000 },
      );
      const logos = page.locator(".agent-logos");
      await logos.scrollIntoViewIfNeeded();
      await logos.locator("img").nth(1).waitFor({ state: "attached" });
      await page.setViewportSize(low.viewport);
      await page.locator("footer").scrollIntoViewIfNeeded();
      await starts("footer", 4);
      await context.close();
    }
    checks.push("every part starts when the browser reports late");

    // The same page on a computer that draws at once, on one with a 40 Hz
    // screen, and on one that needs longer for each picture than there is time
    // for.
    for (const [cost, hertz] of [
      [0, 0],
      [0, 40],
      [70, 0],
    ] as const) {
      const context = await browser.newContext(low);
      await context.addInitScript(
        ([cost, hertz]) => {
          const count = window as unknown as { draws: number };
          count.draws = 0;
          const gl = WebGL2RenderingContext.prototype;
          const draw = gl.drawArrays;
          gl.drawArrays = function (...args) {
            if (!(this.canvas as HTMLCanvasElement).closest("footer"))
              return draw.apply(this, args);
            // A picture takes two steps, and only the second one goes to the screen.
            if (this.getParameter(this.FRAMEBUFFER_BINDING)) return;
            count.draws++;
            const end = performance.now() + cost;
            while (performance.now() < end);
          };
          if (!hertz) return;
          const beat = 1000 / hertz;
          window.requestAnimationFrame = (callback) => {
            const next = (Math.floor(performance.now() / beat) + 1) * beat;
            return window.setTimeout(
              () => callback(next),
              next - performance.now(),
            );
          };
          window.cancelAnimationFrame = (id) => window.clearTimeout(id);
        },
        [cost, hertz] as const,
      );
      const page = await context.newPage();
      await page.goto(app.origin);
      await page.locator("footer").scrollIntoViewIfNeeded();
      const draws = () =>
        page.evaluate(() => (window as unknown as { draws: number }).draws);
      await page.locator("footer [data-black-hole=drawn]").waitFor();
      if (cost === 0)
        await page.waitForFunction(
          () => (window as unknown as { draws: number }).draws > 100,
        );
      else {
        let before = -1;
        for (let now = await draws(); now !== before; now = await draws()) {
          assert.ok(
            now < 100,
            "The black hole must stop when frames are slow.",
          );
          before = now;
          await page.waitForTimeout(1000);
        }
        assert.ok(before > 2, "It must try before it stops.");
        await page.locator("footer [data-black-hole=drawn] canvas").waitFor();
      }
      await context.close();
    }
    checks.push("black hole: turns where it can, stands still where it can't");
  }

  if (parts.has("sections")) {
    // The name at the end of one question keeps changing, under the pointer and
    // with the answer open. Each one is whole, and starts where the last one did.
    await Promise.all(
      Object.entries({ desktop, phone }).map(async ([size, options]) => {
        const { context, page, errors } = await homepage(options);
        const row = page.locator("#faq summary", {
          has: page.locator("[data-room]"),
        });
        const question = await row.locator(".sr-only").textContent();
        await row.evaluate((summary) => {
          summary.scrollIntoView({ block: "center", behavior: "instant" });
          const box = summary.querySelector("[data-room]")!.parentElement!;
          const word = box.firstElementChild as HTMLElement;
          const names: { name: string; from: number; to: number }[] = [];
          const faults = new Set<string>();
          const left = word.getBoundingClientRect().left;
          const width = box.getBoundingClientRect().width;
          const look = () => {
            const now = performance.now();
            // The real text is hidden while its letters move.
            if (!word.style.opacity) {
              const name = word.textContent;
              const range = document.createRange();
              range.selectNodeContents(word);
              const text = range.getBoundingClientRect();
              const room = box.getBoundingClientRect();
              if (Math.abs(text.left - left) > 0.5) faults.add(`${name} moved`);
              if (Math.abs(room.width - width) > 0.5)
                faults.add(`${name} changed the room`);
              if (text.right > room.right + 0.5 || text.right > innerWidth)
                faults.add(`${name} is cut`);
              if (names.at(-1)?.name === name) names.at(-1)!.to = now;
              else names.push({ name, from: now, to: now });
            }
            requestAnimationFrame(look);
          };
          look();
          Object.assign(window, { names, faults });
        });
        const seen = () =>
          page.evaluate(() => {
            const { names, faults } = window as any;
            return {
              names: names as { name: string; from: number; to: number }[],
              faults: [...(faults as Set<string>)],
            };
          });
        const isOpen = () =>
          row.evaluate(
            (summary) => (summary.parentElement as HTMLDetailsElement).open,
          );
        // One round is five names of 1.5 seconds each.
        const round = async (how: string) => {
          const before = (await seen()).names.length;
          // Five names take 7.5 seconds, and each may take twice as long.
          await page.waitForFunction(
            (before) => {
              const { names } = window as any;
              const fresh = (names as { name: string }[]).slice(before);
              return new Set(fresh.map(({ name }) => name)).size >= 5;
            },
            before,
            { timeout: 15_000 },
          );
          const { names, faults } = await seen();
          const fresh = names.slice(before);
          assert.deepEqual(faults, [], `${size}, ${how}`);
          assert.equal(
            new Set(fresh.map(({ name }) => name)).size,
            5,
            `${size}, ${how}: ${fresh.map(({ name }) => name)}`,
          );
          // A name rests for 1.2 seconds. Slow frames make a stay look up to half a
          // second shorter, or longer.
          for (const { name, from, to } of fresh.slice(0, -1))
            assert.ok(
              to - from > 700 && to - from < 4000,
              `${size}, ${how}: ${name} stayed ${Math.round(to - from)} ms`,
            );
        };
        if (size === "desktop") {
          await row.hover();
          await round("under the pointer");
          await row.click();
        } else await row.tap();
        assert.equal(await isOpen(), true);
        await round("with the answer open");
        assert.equal(await row.locator(".sr-only").textContent(), question);
        assert.equal(
          await row
            .locator("[data-room]")
            .first()
            .evaluate((room) => Boolean(room.closest("[aria-hidden=true]"))),
          true,
          "A screen reader hears one question that does not change.",
        );

        const stands = async (how: string) => {
          // A name that was on its way still arrives. Two would take longer.
          const until = Date.now() + 10_000;
          for (let before = -1; before !== (await seen()).names.length;) {
            assert.ok(Date.now() < until, `${size}, ${how}`);
            before = (await seen()).names.length;
            await page.waitForTimeout(2500);
          }
        };
        if (size === "desktop") {
          await page.locator("#faq summary").nth(2).focus();
          await page.keyboard.press(TAB);
          assert.equal(
            await row.evaluate((summary) => summary.matches(":focus-visible")),
            true,
          );
          await stands("with keyboard focus");
          await row.evaluate((summary) => (summary as HTMLElement).blur());
        }
        await page.evaluate(() => scrollTo({ top: 0, behavior: "instant" }));
        await stands("off the screen");
        await row.scrollIntoViewIfNeeded();
        await page.emulateMedia({ reducedMotion: "reduce" });
        await stands("with reduced motion");
        assert.equal((await seen()).names.at(-1)!.name, "Claude Code?");
        assert.deepEqual(errors, []);
        await context.close();
      }),
    );
    checks.push(
      "questions: the name keeps changing, and stands still when asked",
    );

    // The connections: which ones are only coming, names that line up, docs links,
    // and logos that are gray only where a pointer can bring their color back.
    await Promise.all(
      Object.entries({ desktop, phone }).map(async ([size, options]) => {
        const { context, page, errors } = await homepage(options);
        const section = page.getByRole("region", { name: "Connections" });
        const cells = section.getByRole("listitem");
        const agents = section.locator(".agent-logos");
        // The logos of the other agents wait until someone comes near. Until then
        // the stylesheet alone shows the first one.
        assert.equal(await agents.locator("img").count(), 1);
        const state = () =>
          agents.evaluate((box) => {
            const all = [...box.children] as HTMLImageElement[];
            const opacity = all.map((logo) => getComputedStyle(logo).opacity);
            return {
              logo: opacity.indexOf("1"),
              shown: opacity.filter((value) => Number(value) > 0).length,
              filter: (box as HTMLElement).style.filter,
              loaded: all.filter((logo) => logo.naturalWidth).length,
            };
          });
        const alone = await state();
        assert.deepEqual([alone.logo, alone.shown], [0, 1], "The first logo.");
        const show = () =>
          agents.evaluate((box) =>
            box.scrollIntoView({ block: "center", behavior: "instant" }),
          );
        await show();
        assert.equal(await cells.count(), 12);
        const names = await section
          .getByRole("heading", { level: 3 })
          .allTextContents();
        assert.deepEqual(
          names.filter((name) => name.includes("Coming soon")),
          ["PostHog", "GitLab", "Datadog", "Sentry"].map(
            (name) => `${name}, Coming soon`,
          ),
        );
        assert.deepEqual(
          await cells.evaluateAll((items) =>
            items.map((cell) => cell.querySelector("a")?.href ?? null),
          ),
          [...CONNECTION_GUIDES, null, null, null, null],
        );
        assert.equal(
          await section.locator("a, button, [tabindex='0']").count(),
          CONNECTION_GUIDES.length,
        );
        for (const width of size === "phone" ? [390, 360, 320] : [1512, 1024]) {
          await page.setViewportSize({ width, height: 860 });
          const faults = await section.evaluate((section) => {
            const faults: string[] = [];
            const rows = new Map<number, number>();
            for (const cell of section.querySelectorAll("li")) {
              const name = cell.querySelector("h3")!;
              const what = name.textContent;
              const top = Math.round(cell.getBoundingClientRect().top);
              const at = name.getBoundingClientRect().top;
              if (Math.abs((rows.get(top) ?? at) - at) > 0.5)
                faults.push(`${what} is not in line`);
              rows.set(top, at);
              const logo = cell.querySelector(".connection-logo")!;
              const soon = cell.querySelector(".connection-soon");
              const gap = soon
                ? soon.getBoundingClientRect().left -
                  logo.getBoundingClientRect().right
                : 99;
              if (gap < 6) faults.push(`${what}: ${gap}px beside the logo`);
              const text = cell.querySelector("p")!;
              const lines = Math.round(
                text.getBoundingClientRect().height /
                  parseFloat(getComputedStyle(text).lineHeight),
              );
              if (lines > (innerWidth < 360 ? 3 : 2))
                faults.push(`${what} takes ${lines} lines`);
            }
            if (document.documentElement.scrollWidth > innerWidth)
              faults.push("The page scrolls sideways.");
            return faults;
          });
          assert.deepEqual(faults, [], `${width}px`);
        }
        await page.setViewportSize(options.viewport);
        await show();

        const look = (index: number) =>
          cells
            .nth(index)
            .locator(".connection-logo")
            .evaluate((logo) => getComputedStyle(logo).filter);
        const turns = async (index: number, filter: string) =>
          page.waitForFunction(
            ([logo, filter]) =>
              getComputedStyle(logo as Element).filter === filter,
            [
              await cells
                .nth(index)
                .locator(".connection-logo")
                .elementHandle(),
              filter,
            ] as const,
            { timeout: 5000 },
          );
        if (await page.evaluate(() => matchMedia("(hover: hover)").matches)) {
          await cells.nth(3).hover();
          await turns(3, "brightness(1) invert(0)");
          await turns(0, "brightness(0) invert(0.6)");
          // The agents always have their colors.
          await cells.nth(7).hover();
          await page.waitForTimeout(400);
          assert.equal(await look(7), "none");
          await cells.nth(3).hover();
          assert.equal(await look(7), "none");
        } else {
          assert.equal(size, "phone");
          assert.equal(await look(0), "none");
        }

        // One agent's logo at a time, sharp at rest.
        const until = Date.now() + 10_000;
        while ((await state()).loaded < 6) {
          assert.ok(Date.now() < until, `${size}: a logo did not load.`);
          await page.waitForTimeout(100);
        }
        const seen = new Set<number>();
        let melted = false;
        for (let i = 0; i < 60; i++) {
          const now = await state();
          if (now.shown === 1) {
            assert.equal(now.filter, "", "A logo at rest is sharp.");
            seen.add(now.logo);
          } else {
            assert.equal(now.shown, 2);
            assert.equal(now.filter.includes("#melt"), engine !== "webkit");
            melted = true;
          }
          await page.waitForTimeout(100);
        }
        assert.ok(melted && seen.size >= 3, `${size}: saw ${[...seen].join()}`);
        const changes = () =>
          agents.evaluate(async (box) => {
            let count = 0;
            const watch = new MutationObserver((all) => (count += all.length));
            watch.observe(box, { subtree: true, attributes: true });
            await new Promise((done) => setTimeout(done, 2500));
            watch.disconnect();
            return count;
          });
        await page.evaluate(() => scrollTo({ top: 0, behavior: "instant" }));
        const rests = async (fault: string) => {
          const until = Date.now() + 10_000;
          while (await changes()) assert.ok(Date.now() < until, fault);
        };
        await rests("It works while nobody can see it.");
        await page.emulateMedia({ reducedMotion: "reduce" });
        await show();
        await rests("It moves with reduced motion.");
        assert.equal((await state()).logo, 0);
        assert.deepEqual(errors, []);
        await context.close();
      }),
    );
    // An agent names a bug that is still open, never one that was closed.
    await Promise.all(
      Object.entries({ desktop, phone }).map(async ([size, options]) => {
        const { context, page, errors } = await homepage(options, "/#console");
        const product = page.getByRole("region", { name: "Product" });
        const tab = (name: string) =>
          product
            .getByRole("button", { name: new RegExp(`^${name}( \\d+)?$`) })
            .filter({ visible: true })
            .first()
            .click();
        const agent = (id: string) =>
          product
            .getByRole("listitem")
            .filter({ has: page.locator(`[data-row="${id}"]`) });
        const shop = agent("shop");
        const close = async (title: string) => {
          await tab("Findings");
          await product
            .locator("[data-row]")
            .filter({ hasText: title, visible: true })
            .first()
            .click();
          const state = product
            .getByRole("button", { name: /^State: / })
            .filter({ visible: true });
          await state.click();
          await page
            .getByRole("menu")
            .getByRole("menuitemradio", { name: "Invalid", exact: true })
            .click();
          const dialog = product.getByRole("dialog", { name: "Not a bug" });
          const confirm = dialog.getByRole("button", {
            name: "Mark not a bug",
          });
          assert.equal(await confirm.isDisabled(), true);
          await dialog
            .getByLabel("Why is this expected?")
            .fill("This is expected.");
          await confirm.click();
        };
        const bugs = [
          "A slow payment charges the customer twice",
          "Discounts vanish at the bank check",
          "A slow payment looks like a failed one",
          "Two people can buy the last bag",
        ];
        // Only the digit that changes rolls, and its text is plain at every moment.
        await tab("Findings");
        await product
          .locator("[data-row]")
          .filter({ hasText: bugs[0]!, visible: true })
          .first()
          .click();
        const place = product
          .getByText(/^\d+ of \d+$/)
          .filter({ visible: true });
        const step = async (name: string) => {
          const watch = await place.evaluateHandle((el) => {
            const seen = { texts: [] as string[], rolling: 0 };
            new MutationObserver(() => {
              seen.texts.push(el.textContent);
              seen.rolling = Math.max(
                seen.rolling,
                new Set(
                  [...el.querySelectorAll("[data-face]")].map(
                    (face) => face.parentElement,
                  ),
                ).size,
              );
            }).observe(el, {
              childList: true,
              characterData: true,
              subtree: true,
            });
            return seen;
          });
          await product
            .getByRole("button", { name })
            .filter({ visible: true })
            .click();
          await page.waitForFunction(
            (seen) =>
              seen.texts.length > 0 && !document.querySelector("[data-face]"),
            watch,
          );
          return watch.jsonValue();
        };
        const [first, last] = (await place.innerText()).split(" of ");
        const next = `${Number(first) + 1} of ${last}`;
        const forward = await step("Next finding");
        assert.equal(forward.rolling, 1, `${size}: one digit rolls`);
        assert.deepEqual([...new Set(forward.texts)], [next], size);
        await page.emulateMedia({ reducedMotion: "reduce" });
        const back = await step("Previous finding");
        assert.equal(back.rolling, 0, `${size}: reduced motion stands still`);
        assert.equal(await place.innerText(), `${first} of ${last}`, size);
        await page.emulateMedia({ reducedMotion: null });
        await tab("Agents");
        // Each agent says what starts it, and one is at work.
        await shop.getByText("Every day at 2:00 AM").waitFor();
        await agent("api").getByText("Running", { exact: true }).waitFor();
        await agent("api").getByText("On deployment").first().waitFor();
        await agent("help").getByText("Manual", { exact: true }).waitFor();
        const open = [
          "1 finding",
          "3 findings",
          "2 findings",
          "1 finding",
          "No findings",
        ];
        await shop.getByText(open[0]!, { exact: true }).waitFor();
        for (const [index, bug] of bugs.entries()) {
          await close(bug);
          await tab("Agents");
          await shop.getByText(open[index + 1]!, { exact: true }).waitFor();
        }
        // The tabs of a run, by keyboard, and the way back to the same filter.
        await tab("Runs");
        await product
          .getByRole("button", { name: "Filter", exact: true })
          .click();
        await page
          .getByRole("menu")
          .getByRole("menuitemcheckbox", { name: "Verify" })
          .click();
        await page.keyboard.press("Escape");
        const runs = product.locator('[data-row^="R-"]');
        assert.equal(await runs.count(), 2, size);
        await runs.first().click();
        const findings = product.getByRole("tab", { name: "Findings" });
        await findings.focus();
        await page.keyboard.press("ArrowRight");
        const activity = product.getByRole("tab", { name: "Activity" });
        assert.equal(await activity.getAttribute("aria-selected"), "true");
        await product.getByText("The second page repeats nothing").waitFor();
        await product.getByRole("button", { name: "All runs" }).click();
        await runs.first().waitFor();
        assert.equal(await runs.count(), 2, size);
        // A draft has to be marked ready before it can be merged.
        await tab("Reviews");
        await product
          .locator('[data-row="SUN-65"]')
          .filter({ visible: true })
          .click();
        const files = product.getByRole("tab", { name: /^Files changed/ });
        await files.click();
        const edges = await files.evaluate((el) => {
          const own = el.getBoundingClientRect();
          const box = el.parentElement!.getBoundingClientRect();
          return [own.left - box.left, box.right - own.right];
        });
        assert.ok(
          edges.every((edge) => edge >= -1),
          `${size}: ${edges}`,
        );
        const merge = product.getByRole("button", { name: "Merge to main" });
        assert.equal(await merge.count(), 0, size);
        await product
          .getByRole("button", { name: "Mark ready for review" })
          .click();
        await merge.click();
        await product
          .getByRole("dialog")
          .getByRole("button", { name: "Merge to main" })
          .click();
        await product
          .getByRole("status")
          .getByText(/Merged #135/)
          .waitFor();
        assert.deepEqual(errors, [], size);
        await context.close();
      }),
    );
    checks.push("console: agents count open bugs, and runs keep their filter");

    const [homeText, index] = await Promise.all(
      ["/home.md", "/llms.txt"].map(async (path) =>
        (await fetch(app.origin + path)).text(),
      ),
    );
    for (const name of ["PostHog", "GitLab", "Datadog", "Sentry"]) {
      assert.ok(homeText!.includes(`- ${name} (coming soon): `), name);
      assert.ok(!index!.includes(name), `llms.txt names ${name}.`);
    }
    checks.push(
      "connections: names in line, true colors, and quiet off screen",
    );
  }

  if (parts.has("links")) {
    {
      // A page that links to the blog leaves the covers of its posts alone.
      const context = await browser.newContext(desktop);
      const page = await context.newPage();
      const covers: string[] = [];
      page.on("request", (request) => {
        const { pathname } = new URL(request.url());
        if (pathname.endsWith("/cover.webp")) covers.push(pathname);
      });
      const prepared = page.waitForRequest(
        (request) =>
          new URL(request.url()).pathname === "/blog" &&
          request.resourceType() === "fetch",
      );
      await page.goto(`${app.origin}/guides`, { waitUntil: "networkidle" });
      await prepared;
      await page.evaluate(() => scrollTo(0, document.body.scrollHeight));
      // Links near the edge of the screen are prepared a moment later.
      await page.waitForTimeout(1000);
      await page.waitForLoadState("networkidle");
      assert.deepEqual(covers, [], "The covers wait for the blog");
      await page.goto(`${app.origin}/blog`, { waitUntil: "networkidle" });
      assert(covers.length > 0, "The blog shows its covers");
      checks.push("blog covers load only on the blog");
      await context.close();
    }
    {
      const context = await browser.newContext(desktop);
      const page = await context.newPage();
      await page.goto(`${app.origin}/privacy`, { waitUntil: "networkidle" });
      await page.locator("main section").last().scrollIntoViewIfNeeded();
      await page.waitForLoadState("networkidle");
      const scripts = await page.evaluate(() =>
        Promise.all(
          performance
            .getEntriesByType("resource")
            .filter(({ name }) => name.includes("/_next/static/chunks/"))
            .map(({ name }) => fetch(name).then((response) => response.text())),
        ),
      );
      assert.ok(scripts.length > 0);
      assert.equal(await page.locator("[data-black-hole]").count(), 0);
      assert.ok(!scripts.some((script) => script.includes("data-black-hole")));
      await context.close();
      checks.push("footer: other pages do not load the black hole");
    }

    {
      const context = await browser.newContext(desktop);
      const page = await context.newPage();
      const target = "/#finding/example";
      await page.goto(app.origin + target);
      await page.waitForURL((url) => url.pathname === "/sign-in");
      assert.equal(
        new URL(page.url()).searchParams.get("redirect_url"),
        target,
      );
      const invite = await fetch(`${app.origin}/?workspaceInvite=example`, {
        redirect: "manual",
      });
      assert.match(invite.headers.get("location") ?? "", /^[^?]*\/sign-in\?/);
      checks.push("workspace and invitation links lead to sign-in and back");
      await context.close();
    }

    {
      const { context, page, errors } = await homepage(desktop, "/#console");
      const at = (address: string) =>
        page.waitForURL(app.origin + address, { timeout: 10_000 });
      await page.evaluate(() =>
        (
          window as unknown as { next: { router: { push(url: string): void } } }
        ).next.router.push("/"),
      );
      await at("/");
      await page.reload();
      await page.waitForLoadState("networkidle");
      await at("/");
      await page.goBack();
      await page.waitForLoadState("networkidle");
      await at("/#console");
      for (const way of ["replace", "push"]) {
        await page.evaluate((way) => {
          location.hash = "features";
          const { router } = (
            window as unknown as {
              next: { router: Record<string, (url: string) => void> };
            }
          ).next;
          router[way]!("/");
        }, way);
        await at("/");
        await page.waitForTimeout(500);
        await at("/");
      }
      assert.deepEqual(errors, []);
      checks.push('a section stays left when the page goes to "/"');
      await context.close();
    }

    {
      // Prices moved to the homepage, and old links to them must keep working.
      for (const path of ["/pricing", "/pricing.md"]) {
        const response = await fetch(app.origin + path, { redirect: "manual" });
        assert.equal(response.status, 308, path);
        assert.equal(response.headers.get("location"), "/#pricing", path);
      }
      // An address nobody has gets a page of the site. One that may be a workspace, or that
      // belongs to the app, still leads to sign-in, and says nothing about what exists.
      for (const path of ["/acme", "/acme/findings", "/admin"]) {
        const response = await fetch(app.origin + path, {
          redirect: "manual",
          headers: { accept: "text/html", "sec-fetch-dest": "document" },
        });
        assert.equal(response.status, 307, path);
        assert.match(response.headers.get("location")!, /\/sign-in\?/, path);
      }
      assert.equal((await fetch(`${app.origin}/dashboard/acme`)).status, 404);
      const { context, page } = await homepage(phone, "/support");
      // Support stands alone. Legal pages put their links in the phone menu.
      for (const path of ["/support", "/privacy", "/terms"]) {
        await page.goto(app.origin + path);
        await page.locator("h1").waitFor();
        assert.equal(await page.locator("main nav").count(), 0, path);
        if (path !== "/support") {
          await page.getByRole("button", { name: "Open navigation" }).click();
          const menu = page.getByRole("dialog");
          assert.deepEqual(
            await menu
              .getByRole("navigation")
              .getByRole("link")
              .allInnerTexts(),
            ["Privacy", "Terms", "Docs", "Contact support", "Sign in"],
          );
          assert.equal(
            await menu.locator('[aria-current="page"]').getAttribute("href"),
            path,
          );
          await page.keyboard.press("Escape");
          await menu.waitFor({ state: "hidden" });
        }
      }
      for (const path of ["/no/such/page", "/No-Such-Page", "/blog/nothing"]) {
        const response = await page.goto(app.origin + path);
        assert.equal(response!.status(), 404, path);
        await page.getByRole("heading", { name: "Page not found" }).waitFor();
        assert.deepEqual(
          await page
            .locator("main a")
            .evaluateAll((links) =>
              links.map((link) => link.getAttribute("href")),
            ),
          ["/", "https://docs.luxagent.dev"],
          path,
        );
        await checkHomepageLayout(page);
      }
      // The browser asks for the icon again at every new address unless told to
      // keep it.
      for (const icon of ["/brand/lux-icon.png", "/logo.png"]) {
        const response = await page.request.get(app.origin + icon);
        assert.equal(response.status(), 200, icon);
        assert.match(
          response.headers()["cache-control"] ?? "",
          /max-age=[1-9]/,
          `${icon} can be reused`,
        );
      }
      checks.push("old prices, unknown addresses and app addresses lead on");
      await context.close();
    }

    {
      // The path an agent takes: read the homepage, then follow its link.
      const response = await fetch(`${app.origin}/llms.txt`);
      assert.equal(response.status, 200);
      assert.match(response.headers.get("content-type") ?? "", /^text\/plain/);
      const text = await response.text();
      await writeFile(`${output}/llms.txt`, text);
      for (const fact of [
        "## Good fit",
        "## Not a good fit",
        "## What to set up first",
        `${DEFAULT_TEST.maxMinutes} minutes`,
        `$${(DEFAULT_TEST.maxCostCents / 100).toFixed(2)}`,
        "- Buy Lux credits, from $1 to $500",
        "/mcp",
        "/demo): the Lux dashboard",
        "- Pull request checks:",
        "Draft fixes do not support private repositories yet.",
      ])
        assert.ok(text.includes(fact), `llms.txt must include: ${fact}`);
      assert.doesNotMatch(text, /undefined|NaN|\[object/);
      // Lux chooses where to look, so nothing may ask a person for a topic.
      const home = await (await fetch(`${app.origin}/home.md`)).text();
      assert.doesNotMatch(home, /what to look for|public (GitHub )?repositor/i);
      checks.push("agents: llms.txt has the facts");
    }
  }
} finally {
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify(
      {
        command: "bun run build && node test/homepage-browser.ts",
        browser: browser.version(),
        checks,
      },
      null,
      2,
    ),
  );
  await browser.close();
  app.close();
}
console.log(`Homepage: ${checks.length} checks passed. See ${output}/.`);
