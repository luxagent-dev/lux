// Failures: the homepage scrolls sideways, logs errors, or loses its fonts; a
// link goes nowhere or to the wrong page; the demo console, its list, its menus, or the
// links that open it stop working; the page needs scripts to be read; its
// styles or fonts reach another page, or the product's reach it; a workspace
// link stops leading to sign-in; search engines and link previews lose the
// title, address, structured data, or picture; or an agent that reads the
// homepage can't find llms.txt, or finds one that lacks the facts it needs; or a
// section's address comes back after the page is left for "/"; or the drawing
// behind the headline leaves no picture without WebGL, goes on when nobody can
// see it or motion is off, moves the page, or catches a click.
//
// Sign-in and sign-up share the homepage's look. They fail when a font falls
// back, the page scrolls sideways, a link or the return address is lost, the
// heading moves between the two, the loading form's buttons are empty, a
// blocked Clerk script leaves no message, the lighthouse is drawn before the
// form, or the page breaks the UI policy. The lighthouse also fails when it
// goes on turning on a computer that can't keep up, or stops on one that can.
//
//   bun run build && node test/homepage-browser.ts
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import {
  chromium,
  type BrowserContextOptions,
  type Locator,
  type Page,
} from "playwright";
import { contentPages } from "../app/content-pages.ts";
import { HOSTED_MARKUP_PERCENT } from "../src/pricing.ts";
import { DEFAULT_TEST } from "../src/test-defaults.ts";
import { reviewUnmeasuredContrast } from "./ui-contrast.ts";
import { checkHomepageLayout } from "./homepage-layout.ts";
import { checkAccountPage } from "./account-page-audit.ts";
import { startProductionApp } from "./production-app.ts";

const output = "test-results/homepage";
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
await mkdir(output, { recursive: true });
const app = await startProductionApp();
const browser = await chromium.launch(
  process.platform === "darwin" ? { channel: "chrome" } : {},
);
const checks: string[] = [];
const HEADLINE =
  "Lux is an autonomous software engineer that finds and fixes bugs in your codebase.";
const desktop = { viewport: { width: 1440, height: 900 } };
const phone = {
  viewport: { width: 390, height: 844 },
  hasTouch: true,
  isMobile: true,
};

// Where each link must lead. Links to a part of the page start with "#".
const LINKS: Record<string, string> = {
  "Get started": "/sign-up",
  "See what Lux finds": "/sign-up",
  "Real bugs Lux found, fixed by people": "/results",
  "View source on GitHub": "https://github.com/luxagent-dev/lux",
  "View on GitHub": "https://github.com/luxagent-dev",
  "Use your own key": "/sign-up",
  "Sign in": "/sign-in",
  Website: "/",
  "For agents": "/llms.txt",
  Guides: "/guides",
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
        probe.style.cssText = "position:fixed;top:20px;padding:12px;color:red";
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
      // Agent options reposition content on transitionend.
      if (path === "/demo") {
        const ended = await root.evaluate(async (container) => {
          const probe = document.createElement("div");
          probe.className = "options-panel";
          probe.style.cssText = "height:1px;transition-duration:1s";
          const panel = document.createElement("div");
          panel.dataset.agentOptions = "";
          panel.append(probe);
          container.append(panel);
          const end = new Promise<string>((resolve) => {
            probe.ontransitionend = (event) => resolve(event.propertyName);
            setTimeout(() => resolve("no event"), 1000);
          });
          probe.getBoundingClientRect();
          probe.style.height = "10px";
          const result = await end;
          panel.remove();
          return result;
        });
        assert.equal(ended, "height");
      }
    } finally {
      await context.unrouteAll({ behavior: "ignoreErrors" });
      await context.close();
    }
  }
  // The walkthrough plays once, stops for a visitor who chooses a step, and
  // never changes the height of the page.
  for (const options of [desktop, phone]) {
    const page = await browser.newPage(options);
    try {
      await page.clock.install();
      await page.goto(app.origin, { waitUntil: "networkidle" });
      await page.clock.pauseAt(Date.now() + 60000);
      const part = page.locator("#walkthrough");
      await part.evaluate((section) =>
        section.scrollIntoView({ behavior: "instant" }),
      );
      const step = (n: number) => part.locator("li button").nth(n);
      const current = part.locator('[aria-current="step"]');
      // Its code arrives in real time, but its frames run on the test's clock.
      const pause = part.getByRole("button", { name: "Pause walkthrough" });
      for (let tries = 0; tries < 100 && !(await pause.count()); tries++) {
        await page.clock.runFor(32);
        await page.waitForTimeout(50);
      }
      await pause.waitFor();
      await step(0).and(current).waitFor();
      const height = (await part.boundingBox())!.height;
      await page.clock.runFor(3400);
      await step(1).and(current).waitFor();
      await step(4).press("Enter");
      await step(4).and(current).waitFor();
      await page.clock.runFor(8000);
      assert.equal(await step(4).getAttribute("aria-current"), "step");
      assert.equal(await pause.count(), 0);
      assert.equal((await part.boundingBox())!.height, height);
    } finally {
      await page.close();
    }
  }
  {
    // Without motion it rests on the step that shows the bug.
    const page = await browser.newPage({
      ...desktop,
      reducedMotion: "reduce",
    });
    try {
      await page.goto(app.origin, { waitUntil: "networkidle" });
      const part = page.locator("#walkthrough");
      await part.scrollIntoViewIfNeeded();
      await part.getByRole("button", { name: "Next step" }).waitFor();
      await page.waitForTimeout(4000);
      assert.equal(
        await part.locator("li button").nth(2).getAttribute("aria-current"),
        "step",
      );
      assert.equal(
        await part.getByRole("button", { name: /(Play|Pause)/ }).count(),
        0,
      );
    } finally {
      await page.close();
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
      // Where the pointer is says which moment is drawn.
      const moves = async (page: Page) => {
        const at = () =>
          page
            .locator("[data-hero-background] svg")
            .evaluate((pointer) => pointer.style.transform);
        const before = await at();
        await page.waitForTimeout(400);
        return (await at()) !== before;
      };
      const context = await browser.newContext(options);
      try {
        const page = await context.newPage();
        await page.goto(app.origin, { waitUntil: "domcontentloaded" });
        await page.evaluate(() => document.fonts.ready.then(() => undefined));
        const first = await where(page);
        await background(page, "drawn");
        assert.deepEqual(await where(page), first, name);
        assert.equal(await moves(page), true, `${name}: it plays`);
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
        await page.waitForTimeout(200);
        assert.equal(await moves(page), false, `${name}: off screen it stops`);
        await page.evaluate(() => window.scrollTo(0, 0));
        await page.waitForTimeout(200);
        assert.equal(await moves(page), true, `${name}: and goes on`);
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

        await page.emulateMedia({ reducedMotion: "reduce" });
        await background(page, "drawn");
        await page.waitForTimeout(500);
        assert.equal(await moves(page), false, `${name}: reduced motion`);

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

  for (const [name, options] of Object.entries({ desktop, phone })) {
    const { context, page, errors } = await homepage(options);
    await page.getByRole("heading", { level: 1, name: HEADLINE }).waitFor();
    await page.screenshot({ path: `${output}/${name}.png` });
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
            .locator(".nav-track")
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
    const rows = product.locator("[data-inbox] [data-row]");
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
            Math.round(row.firstElementChild!.getBoundingClientRect().x),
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
              ...new Set(all.map((mark) => mark.getBoundingClientRect().width)),
            ]),
          [12],
          `Severity squares must keep their size at ${width} px.`,
        );
      }
    }
    if (name === "desktop") {
      // The open finding shows the same marks as its row, and a check that is
      // still to come shows above it while its saved state stays.
      const open = product.locator("article").first();
      const state = product.getByRole("button", { name: /^State: / });
      const shape = (part: Locator) => part.locator("svg").first().innerHTML();
      const wrench = await shape(rows.first());
      assert.equal(await shape(open), wrench);
      assert.equal(await shape(state), wrench);
      await product.getByRole("button", { name: "More actions" }).click();
      await page.getByRole("menuitem", { name: "Mark fixed" }).click();
      await open.getByText("Checking fix", { exact: true }).waitFor();
      assert.equal(
        await state.getAttribute("aria-label"),
        "State: In progress",
      );
      await page.getByRole("menu").waitFor({ state: "detached" });
      await product.getByRole("button", { name: "More actions" }).click();
      await page.getByRole("menuitem", { name: "Undo mark fixed" }).click();
      await open.locator("p").first().getByText("In progress").waitFor();
    }
    await product.getByRole("button", { name: "Filter" }).last().click();
    const menu = page.getByRole("menu", { name: "Filter" });
    await menu.waitFor();
    assert.ok(
      await menu.evaluate(
        (element) =>
          !!element.closest(".landing") &&
          getComputedStyle(element).backgroundColor === "rgb(23, 23, 23)",
      ),
      "A menu must open inside the page's root, where its styles apply.",
    );
    await page.screenshot({ path: `${output}/${name}-menu.png` });
    await page.keyboard.press("Escape");
    if (name === "desktop") {
      await product.getByRole("button", { name: "More actions" }).click();
      await page.getByRole("menuitem", { name: "Mark fixed" }).click();
      await page
        .getByRole("menu", { name: "More actions" })
        .waitFor({ state: "detached" });
    }
    await page.getByRole("link", { name: "See the run" }).click();
    await product
      .getByText("Another card works after a decline", { exact: true })
      .waitFor();
    // The run shows a fix being checked with the same mark as the list.
    if (name === "desktop")
      await product.locator(".finding-workflow-checking").waitFor();
    assert.equal(new URL(page.url()).hash, "#console");
    const back = product.getByRole("button", { name: "Back", exact: true });
    if (name === "desktop") {
      await back.hover();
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
        await back.elementHandle(),
      );
      assert.deepEqual(await tip.jsonValue(), [
        '"Back"',
        "visible",
        "1",
        "0.5s",
      ]);
    }

    // Each step of the walkthrough can be chosen, and the last one leads to the
    // fix in the console.
    const walk = page.locator("#walkthrough");
    await walk.scrollIntoViewIfNeeded();
    // It answers once it has started to play.
    await walk.getByRole("button", { name: "Pause walkthrough" }).waitFor();
    const step = walk.locator("li button").nth(2);
    await step.press("Enter");
    await step.and(page.locator('[aria-current="step"]')).waitFor();
    await walk.locator('[data-panel="2"]').getByText("2, expected 1").waitFor();
    // Moving focus can cancel the outline transition and start another.
    // Wait for the current colors to settle before measuring contrast.
    await page.waitForFunction(
      (button) => button.getAnimations().length === 0,
      await step.elementHandle(),
      { timeout: 5000 },
    );
    assert.equal(await step.getAttribute("aria-current"), "step");
    // The lighting behind the walkthrough prevents an automatic contrast reading.
    await reviewUnmeasuredContrast(page, [
      {
        rule: "text-contrast",
        status: "unresolved",
        selector: '#walkthrough button[aria-current="step"] > span:last-child',
      },
    ]);
    await walk.getByRole("link", { name: "Review the fix" }).click();
    await product
      .getByRole("heading", { name: "Keep one open payment for each checkout" })
      .waitFor();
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
    // The navigation and the footer both move to the pricing section.
    assert.deepEqual(
      await page
        .getByRole("link", { name: "Pricing", exact: true })
        .evaluateAll((links) => links.map((link) => link.getAttribute("href"))),
      ["#pricing", "#pricing"],
    );
    const links = await page
      .locator("a")
      .evaluateAll((all) => all.map((link) => link.getAttribute("href")));
    for (const href of new Set(links)) {
      assert.ok(href && href !== "#", "Every link needs a destination.");
      if (href.startsWith("#"))
        assert.equal(await page.locator(href).count(), 1, `No part ${href}.`);
      else if (href.startsWith("/")) {
        const response = await fetch(new URL(href, app.origin));
        assert.equal(response.status, 200, href);
      }
    }
    // Search engines find a page through the links to it.
    assert.deepEqual(
      await page.locator('footer a[href^="/guides"]').allTextContents(),
      ["Guides"],
    );
    const index = await context.newPage();
    await index.goto(`${app.origin}/guides`);
    const guideLinks = await index
      .locator("main a")
      .evaluateAll((all) => all.map((link) => link.getAttribute("href")));
    await index.close();
    for (const path of Object.keys(contentPages)) {
      const source = path.startsWith("guides/") ? guideLinks : links;
      assert.ok(source.includes(`/${path}`), `Nothing links to /${path}.`);
    }
    checks.push(`links: all ${links.length} lead to a real page or part`);

    const meta = (selector: string, name: string) =>
      page.locator(selector).first().getAttribute(name);
    // A search result says what Lux is; a link preview repeats the headline.
    assert.match(await page.title(), /^Lux: Autonomous software engineer/);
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
    // Everything it says about the product is also on the page.
    const words = (await page.locator("main").innerText()).replace(/\s+/g, " ");
    for (const feature of entry("SoftwareApplication").featureList as string[])
      assert.ok(words.includes(feature), feature);
    // Every entry that points at another one finds it.
    const ids = new Set(entries.map((item) => item["@id"]));
    for (const { publisher } of entries as { publisher?: { "@id": string } }[])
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
      "Retrying after a timeout charges twice",
      "New key on every try",
      "You set your own limits",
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

  // Sign-in and sign-up follow the homepage. Clerk's script is held back, so
  // this sees the card that keeps its place, then the message that replaces it.
  for (const [name, options] of Object.entries({ desktop, phone })) {
    const context = await browser.newContext(options);
    await context.route(/\/npm\/@clerk\//, (route) => route.abort());
    const page = await context.newPage();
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
        await page.getByRole("link", { name: other }).getAttribute("href"),
        `${path === "/sign-up" ? "/sign-in" : "/sign-up"}?redirect_url=%2Fadmin`,
      );
      assert.deepEqual(
        await page
          .getByRole("navigation", { name: "Lux information" })
          .getByRole("link")
          .allInnerTexts(),
        ["Privacy", "Terms", "Support"],
      );
      assert.equal(
        await page.locator("canvas").isVisible(),
        name === "desktop",
        "The lighthouse is for wide screens.",
      );
      for (const width of name === "phone" ? [320, 390] : [1024, 1440]) {
        await page.setViewportSize({ width, height: 844 });
        assert.equal(
          await page.evaluate(
            () => document.documentElement.scrollWidth > innerWidth,
          ),
          false,
          `${path} must not scroll sideways at ${width} px.`,
        );
      }
      await page.setViewportSize(options.viewport);
      const failed = page.getByRole("alert").getByText(/didn’t load/);
      const drawn = page.locator("[data-ready] canvas");
      const early = await drawn.count();
      // Read second, so a form that arrives in between can't hide a failure.
      if ((await failed.count()) === 0)
        assert.equal(early, 0, "The lighthouse must wait for the form.");
      await failed.waitFor();
      if (name === "desktop") await drawn.waitFor();
      const { failures } = await checkAccountPage(page, policy);
      assert.deepEqual(failures, [], `${path} on a ${name}`);
      await page.screenshot({ path: `${output}${path}-${name}.png` });
    }
    assert.equal(headings[0], headings[1], "The heading must not move.");
    checks.push(`${name}: sign-in and sign-up match the homepage`);
    await context.unrouteAll({ behavior: "ignoreErrors" });
    await context.close();
  }

  // The same page on a computer that draws at once, on one with a 40 Hz
  // screen, and on one that needs longer for each picture than there is time
  // for.
  for (const [cost, hertz] of [
    [0, 0],
    [0, 40],
    [70, 0],
  ] as const) {
    const context = await browser.newContext(desktop);
    await context.addInitScript(
      ([cost, hertz]) => {
        const count = window as unknown as { draws: number };
        count.draws = 0;
        const gl = WebGL2RenderingContext.prototype;
        const draw = gl.drawArrays;
        gl.drawArrays = function (...args) {
          if (!(this.canvas as HTMLCanvasElement).closest("footer"))
            return draw.apply(this, args);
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
    await page.locator("footer [data-ready]").waitFor();
    if (cost === 0)
      await page.waitForFunction(
        () => (window as unknown as { draws: number }).draws > 100,
      );
    else {
      let before = -1;
      for (let now = await draws(); now !== before; now = await draws()) {
        assert.ok(now < 100, "The lighthouse must stop when frames are slow.");
        before = now;
        await page.waitForTimeout(1000);
      }
      assert.ok(before > 2, "It must try before it stops.");
      await page.locator("footer [data-ready] canvas").waitFor();
    }
    await context.close();
  }
  checks.push("lighthouse: turns where it can, stands still where it can't");

  {
    const context = await browser.newContext(desktop);
    const page = await context.newPage();
    const target = "/#finding/example";
    await page.goto(app.origin + target);
    await page.waitForURL((url) => url.pathname === "/sign-in");
    assert.equal(new URL(page.url()).searchParams.get("redirect_url"), target);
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
    await page.locator('footer a[href="/"]').first().click();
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
      `usage plus ${HOSTED_MARKUP_PERCENT}%`,
      "/mcp",
      "/demo): the Lux dashboard",
      "- Pull request checks:",
      "Draft fixes do not support private repositories yet.",
    ])
      assert.ok(text.includes(fact), `llms.txt must include: ${fact}`);
    assert.doesNotMatch(text, /undefined|NaN|\[object/);
    // Lux chooses where to look, so nothing may ask a person for a topic.
    const home = await (await fetch(`${app.origin}/home.md`)).text();
    assert.match(home, /works out where to look/);
    assert.doesNotMatch(home, /what to look for|public (GitHub )?repositor/i);
    checks.push("agents: llms.txt has the facts");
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
