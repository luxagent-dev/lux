// Failures: the homepage scrolls sideways, logs errors, or loses its fonts; a
// link goes nowhere or to the wrong page; the demo console, its menus, or the
// links that open it stop working; the page needs scripts to be read; its
// styles or fonts reach another page, or the product's reach it; a workspace
// link stops leading to sign-in; search engines and link previews lose the
// title, address, structured data, or picture; or an agent that reads the
// homepage can't find llms.txt, or finds one that lacks the facts it needs; or a
// section's address comes back after the page is left for "/".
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
import { chromium, type BrowserContextOptions } from "playwright";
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
const HEADLINE = "Fix everything wrong with your app before you ship";
const desktop = { viewport: { width: 1440, height: 900 } };
const phone = {
  viewport: { width: 390, height: 844 },
  hasTouch: true,
  isMobile: true,
};

// Where each link must lead. Links to a part of the page start with "#".
const LINKS: Record<string, string> = {
  "Get started": "/sign-up",
  "See what a test costs": "/pricing",
  "Use your own key": "/sign-up",
  "Sign in": "/sign-in",
  Website: "/",
  "For agents": "/llms.txt",
  "Test an MCP server": "/guides/test-mcp-server",
  "Test pull requests": "/guides/preview-deployments",
  "Claude Code and Codex": "/guides/claude-code-and-codex",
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
      // Agent options and the homepage replay reposition content on transitionend.
      if (path !== "/sign-in") {
        const property = path === "/demo" ? "height" : "translate";
        const ended = await root.evaluate(async (container, property) => {
          const probe = document.createElement("div");
          probe.className =
            property === "height" ? "options-panel" : "transition-transform";
          probe.style.cssText =
            "height:1px;translate:0px;transition-duration:1s";
          const panel = document.createElement("div");
          panel.dataset.agentOptions = "";
          panel.append(probe);
          container.append(panel);
          const end = new Promise<string>((resolve) => {
            probe.ontransitionend = (event) => resolve(event.propertyName);
            setTimeout(() => resolve("no event"), 1000);
          });
          probe.getBoundingClientRect();
          probe.style.setProperty(property, "10px");
          const result = await end;
          panel.remove();
          return result;
        }, property);
        assert.equal(ended, property);
      }
    } finally {
      await context.unrouteAll({ behavior: "ignoreErrors" });
      await context.close();
    }
  }
  // Choose a step after the replay mounts but before autoplay gets its frame.
  for (const options of [desktop, phone]) {
    const page = await browser.newPage(options);
    try {
      await page.clock.install();
      await page.goto(app.origin, { waitUntil: "networkidle" });
      await page.clock.pauseAt(Date.now() + 60000);
      await page
        .locator("#replay")
        .evaluate((section) => section.scrollIntoView({ behavior: "instant" }));
      await page
        .locator('#replay [aria-label="Finding"][data-glide-on]')
        .waitFor();
      const step = page.locator("#replay li button").nth(1);
      await step.press("Enter");
      await step.and(page.locator('[aria-current="step"]')).waitFor();
      await page.clock.runFor(32);
      assert.equal(await step.getAttribute("aria-current"), "step");
      assert.equal(
        await page.getByRole("button", { name: "Pause replay" }).count(),
        0,
      );
    } finally {
      await page.close();
    }
  }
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
    await page.getByRole("link", { name: "See the test run" }).click();
    await product
      .getByText("Open the same link as someone else", { exact: true })
      .waitFor();
    assert.equal(new URL(page.url()).hash, "#console");
    const back = product.getByRole("button", { name: "Back", exact: true });

    const cancel = async (target: typeof back, label: string) => {
      const old = await target.evaluate(async (button) => {
        const original = button.animate(
          [{ outlineOffset: "0px" }, { outlineOffset: "2px" }],
          1000,
        );
        const oldWait = Promise.all(
          button.getAnimations({ subtree: true }).map((move) => move.finished),
        );
        original.cancel();
        try {
          await oldWait;
          return "resolved";
        } catch (e) {
          return (e as Error).name;
        }
      });
      assert.equal(old, "AbortError");
      await target.evaluate((button) => {
        const animations = button.getAnimations.bind(button);
        const first = button.animate(
          [{ outlineOffset: "0px" }, { outlineOffset: "2px" }],
          1000,
        );
        button.getAnimations = (options) => {
          const current = animations(options);
          Object.defineProperty(button, "getAnimations", { value: animations });
          queueMicrotask(() => {
            first.cancel();
            const replacement = button.animate(
              [{ outlineOffset: "0px" }, { outlineOffset: "1px" }],
              700,
            );
            replacement.onfinish = () =>
              button.setAttribute("data-complete", "true");
          });
          return current;
        };
      });
      console.log("CANCEL", name, label, old);
    };
    if (name === "desktop") {
      await back.hover();
      await cancel(back, "back");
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

    // The replay becomes interactive when it scrolls into view.
    const choices = page.getByRole("radiogroup", {
      name: "Finding",
      exact: true,
    });
    await choices.scrollIntoViewIfNeeded();
    await choices.and(page.locator("[data-glide-on]")).waitFor();
    assert.equal(
      await choices.getByRole("radio", { name: /Slow bank/i }).count(),
      1,
    );
    const step = page.locator("#replay li button").first();
    await step.press("Enter");
    await step.and(page.locator('[aria-current="step"]')).waitFor();
    // Moving focus can cancel the outline transition and start another.
    // Wait for the current colors to settle before measuring contrast.
    await page.waitForFunction(
      (button) => button.getAnimations().length === 0,
      await step.elementHandle(),
      { timeout: 5000 },
    );
    assert.equal(await step.getAttribute("aria-current"), "step");
    // The lighting behind the replay prevents an automatic contrast reading.
    await reviewUnmeasuredContrast(page, [
      {
        rule: "text-contrast",
        status: "unresolved",
        selector: '#replay button[aria-current="step"] > span:last-child',
      },
    ]);
    if (name === "desktop")
      assert.equal(await back.getAttribute("data-complete"), "true");
    const oldColor = await page.addStyleTag({
      content:
        '#replay button[aria-current="step"] > span:last-child { color: #7f7f7f !important; }',
    });
    try {
      await assert.rejects(
        reviewUnmeasuredContrast(page, [
          {
            rule: "text-contrast",
            status: "unresolved",
            selector: '#replay button[aria-current="step"] > span:last-child',
          },
        ]),
        (error) => {
          const result = JSON.parse((error as Error).message);
          console.log("OLD_COLOR", name, result.ratio);
          return (
            result.ratio > 4.42 &&
            result.ratio < 4.45 &&
            result.unobstructed &&
            result.opaque &&
            result.normal
          );
        },
      );
    } finally {
      await oldColor.evaluate((style) => style.remove());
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
      else {
        const response = await fetch(new URL(href, app.origin));
        assert.equal(response.status, 200, href);
      }
    }
    // Search engines find a page through the links to it.
    for (const path of Object.keys(contentPages))
      assert.ok(links.includes(`/${path}`), `Nothing links to /${path}.`);
    checks.push(`links: all ${links.length} lead to a real page or part`);

    const meta = (selector: string, name: string) =>
      page.locator(selector).first().getAttribute(name);
    // A search result says what Lux is; a link preview repeats the headline.
    assert.match(await page.title(), /^Lux: AI testing agent/);
    for (const preview of ['property="og:title"', 'name="twitter:title"'])
      assert.equal(
        await meta(`meta[${preview}]`, "content"),
        `Lux: ${HEADLINE}`,
      );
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
      "Bank check drops the discount",
      "You set your own limits",
      "Use your own AI key",
    ])
      assert.ok(
        (await page.locator("main").innerText())
          .replace(/\s+/g, " ")
          .includes(text),
        text,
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
