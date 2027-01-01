// The small details of the public pages. A release doesn't run this file, so what it finds is fixed in
// the next one. test/search-pages-browser.ts has what stops a release.
//
// Failures: a link to a section stops beside it; the footer moves when one page replaces another; the
// link beside a post's heading fades or is colored wrong; or Back and Forward lose the visitor's place.
//
//   bun run build && node test/site-details-browser.ts
import assert from "node:assert/strict";
import { firefox, type BrowserContextOptions } from "playwright";
import { desktop, engine, TAB } from "./site-browser.ts";
import { app, browser, open, phone, walk } from "./site-pages.ts";

const POST = "blog/bugs-lux-found";
const checks: string[] = [];
// Firefox scrolls and keeps its history in its own way, so a run in Chrome tries it too. scripts/test-suite.mjs
// downloads it for a file that imports it itself.
const otherBrowser = engine === "chrome" ? await firefox.launch() : undefined;

// The link beside a post's heading: it fades in under the pointer, and keeps its colors.
async function headingLinks() {
  const { context, page, errors } = await open(POST, desktop);
  const headings = page.locator("main section h2");
  const ids = await headings.evaluateAll((all) => all.map(({ id }) => id));
  const heading = headings.nth(1);
  const link = page.locator('a[aria-label="Link to this section"]').nth(1);
  const shown = () =>
    link.evaluate(async (link) => {
      await Promise.allSettled(
        link.getAnimations().map((fade) => fade.finished),
      );
      return getComputedStyle(link).opacity;
    });
  // A fade takes longer than its own time on a busy machine.
  const fades = async (opacity: string, color?: string) =>
    page.waitForFunction(
      ([link, opacity, color]) => {
        const style = getComputedStyle(link as Element);
        return style.opacity === opacity && (!color || style.color === color);
      },
      [await link.elementHandle(), opacity, color] as const,
      { timeout: 5000 },
    );
  const ink = await heading.evaluate((h) => getComputedStyle(h).color);
  await heading.scrollIntoViewIfNeeded();
  await page.mouse.move(5, 500);
  await fades("0");
  const before = (await heading.boundingBox())!;
  await heading.hover();
  await fades("1");
  assert.deepEqual(await heading.boundingBox(), before);
  // On the way from the heading to the link it never goes.
  for (const x of [2, -4, -12, -20]) {
    await page.mouse.move(before.x + x, before.y + before.height / 2);
    assert.equal(await shown(), "1", `${x}px`);
  }
  await page.mouse.down();
  await page.mouse.up();
  await page.waitForURL(`**/${POST}#${ids[1]}`);
  // The address changes before the heading stops moving under the pointer.
  await page.waitForFunction(
    (heading) => {
      const margin = parseFloat(getComputedStyle(heading).scrollMarginTop);
      return Math.abs(heading.getBoundingClientRect().top - margin) < 1;
    },
    await heading.elementHandle(),
    { timeout: 5000 },
  );
  await page.mouse.move(5, 500);
  await fades("0");
  await page.keyboard.press(TAB);
  await link.focus();
  await fades("1", ink);
  const looks = () =>
    link.evaluate((link) => {
      const { color, outlineStyle } = getComputedStyle(link);
      const ink = getComputedStyle(link.parentElement!.querySelector("h2")!);
      return {
        light: color === ink.color,
        outlined: outlineStyle !== "none",
      };
    });
  assert.deepEqual(await looks(), { light: true, outlined: true });
  await link.blur();
  // The page went to the section, so the heading has a new place.
  const now = (await heading.boundingBox())!;
  await page.mouse.move(now.x + now.width / 2, now.y + now.height / 2);
  await fades("1", "rgb(133, 133, 133)");
  await page.mouse.move(now.x - 20, now.y + now.height / 2);
  await fades("1", ink);
  assert.deepEqual(errors, []);
  await context.close();
  checks.push("The link beside a heading fades in, and keeps its colors");
}

// Going from the homepage to a post and back must feel like one site.
async function footerStays(name: string, options: BrowserContextOptions) {
  const { moved, swaps } = await walk(options);
  const shift = moved.reduce((sum, { value }) => sum + value, 0);
  assert.ok(
    shift < 0.01,
    `The page jumped by ${shift}: ${JSON.stringify(moved)}. Pages changed at ${swaps.join(", ")}.`,
  );
  checks.push(`${name}: nothing moves from page to page, nor the footer`);
}

// What moved the page, so a failure shows it. The two trips to the console stay together.
function traceSectionLinks() {
  const events: unknown[] = [];
  const controller = new AbortController();
  const record = (source: string) => {
    const sections =
      source === "scroll"
        ? undefined
        : [...document.querySelectorAll("main section[id]")].map((section) => [
            section.id,
            section.getBoundingClientRect().top + scrollY,
            section.clientHeight,
          ]);
    events.push({
      ms: Math.round(performance.now()),
      source,
      path: location.pathname,
      hash: location.hash,
      y: scrollY,
      saved: history.state?.top,
      bottom: sections && document.documentElement.scrollHeight - innerHeight,
      sections,
    });
  };
  for (const type of ["click", "popstate", "scroll", "scrollend"])
    window.addEventListener(type, () => record(type), {
      signal: controller.signal,
    });
  const original = window.scrollTo;
  window.scrollTo = new Proxy(original, {
    apply(target, receiver, args) {
      record(`scrollTo ${JSON.stringify(args)} ${new Error().stack}`);
      return Reflect.apply(target, receiver, args);
    },
  });
  return () => {
    record("stop");
    controller.abort();
    window.scrollTo = original;
    return events;
  };
}

// A section chosen during startup must keep its address, including on Back.
async function earlySectionLink() {
  const page = await browser.newPage(desktop);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    await page.addInitScript(() => {
      // Hold the render task until the browser follows the real click.
      const send = MessagePort.prototype.postMessage;
      const pending: (() => void)[] = [];
      MessagePort.prototype.postMessage = function (...args) {
        pending.push(() => Reflect.apply(send, this, args));
        Object.assign(window, { renderPending: true });
      };
      let early = false;
      addEventListener(
        "click",
        (event) => {
          early = event.isTrusted && !history.state;
        },
        { capture: true, once: true },
      );
      addEventListener(
        "popstate",
        () => {
          Object.assign(window, { earlySection: early && location.hash });
          MessagePort.prototype.postMessage = send;
          for (const resume of pending) resume();
        },
        { once: true },
      );
    });
    await page.goto(`${app.origin}/`);
    await page.waitForFunction(() => "renderPending" in window);
    await page.locator('main a[href="#console"]').first().click();
    assert.equal(
      await page.evaluate(() => Reflect.get(window, "earlySection")),
      "#console",
    );
    await page.waitForFunction(() => Object.hasOwn(history, "pushState"));
    assert.equal(page.url(), `${app.origin}/#console`);
    await page.evaluate(() =>
      document
        .querySelector<HTMLAnchorElement>('footer a[href="/support"]')!
        .click(),
    );
    await page.waitForURL(`${app.origin}/support`);
    await page
      .getByRole("region", { name: "Product" })
      .waitFor({ state: "detached" });
    await page.goBack();
    await page.getByRole("region", { name: "Product" }).waitFor();
    assert.deepEqual(errors, []);
    assert.equal(page.url(), `${app.origin}/#console`);
    checks.push("An early section link keeps its address on Back");
  } finally {
    await page.close();
  }
}

async function slowReload(options: BrowserContextOptions) {
  const { context, page, errors } = await open("", options);
  const scripts = /\.js(?:\?|$)/;
  let resume!: () => void;
  const gate = new Promise<void>((resolve) => (resume = resolve));
  try {
    await page.waitForFunction(() => Object.hasOwn(history, "pushState"));
    await page.evaluate(() => scrollTo({ top: 3000, behavior: "instant" }));
    await page.waitForFunction(() => history.state?.top === 3000);
    await page.route(scripts, async (route) => {
      await gate;
      await route.continue();
    });
    await page.reload({ waitUntil: "commit" });
    await page.waitForFunction(
      () => document.readyState !== "loading" && scrollY === 3000,
    );
    if (options.hasTouch) {
      // Press on the first frame after Next takes over. The browser has
      // already drawn the restored position while the scripts were held.
      const start = page.waitForFunction(() => {
        if (!Object.hasOwn(history, "pushState")) return false;
        const before = scrollY;
        document.querySelector<HTMLElement>('main a[href="#console"]')!.click();
        return [before, scrollY];
      });
      resume();
      assert.deepEqual(await (await start).jsonValue(), [3000, 3000]);
      await page.waitForFunction(() => {
        const target = document.getElementById("console")!;
        const margin = parseFloat(getComputedStyle(target).scrollMarginTop);
        return Math.abs(target.getBoundingClientRect().top - margin) < 4;
      });
      await page.waitForURL(`${app.origin}/#console`);
      assert.deepEqual(errors, []);
      return;
    }
    await page.mouse.move(300, 300);
    await page.mouse.wheel(0, 500);
    await page.waitForFunction(() => scrollY === 3500);
    assert.equal(
      await page.evaluate(() => Object.hasOwn(history, "pushState")),
      false,
    );
    resume();
    await page.waitForFunction(() => Object.hasOwn(history, "pushState"));
    await page.waitForLoadState("networkidle");
    assert.equal(
      await page.evaluate(() => scrollY),
      3500,
      "Keep the place the reader reached before the scripts loaded",
    );
    assert.deepEqual(errors, []);
  } finally {
    resume();
    await context.close();
  }
}

// Back returns to the place the visitor left, though the page they come from is
// shorter. The mistake depends on timing, so this tries many times.
async function goingBack(
  name: string,
  options: BrowserContextOptions,
  engine = browser,
) {
  const { context, page, errors } = await open("", options, engine);
  const place = () => page.evaluate(() => scrollY);
  const scrollTop = (top: number) =>
    page.evaluate((top) => scrollTo({ top, behavior: "instant" }), top);
  // Playwright's own click would scroll to the link first.
  const follow = (link: string) =>
    page.evaluate((link) => {
      const links = [...document.querySelectorAll("a")];
      links.findLast((a) => a.textContent.trim() === link)!.click();
    }, link);
  const home = page.getByRole("region", { name: "Product" });
  const leaveBy = async (link: string) => {
    await follow(link);
    await page.waitForURL((address) => address.pathname !== "/");
  };
  const near = (is: number, was: number, what: string) =>
    assert.ok(Math.abs(is - was) < 4, `${what}: ${is}, not ${was}.`);

  // On a phone the reviews grow when their live version arrives, so the end of
  // the page is not always as far from the top.
  const toEnd = () =>
    page.evaluate(
      () => document.documentElement.scrollHeight - innerHeight - scrollY,
    );
  const backAtEnd = async (was: number, what: string) => {
    if (!options.hasTouch) return near(await place(), was, what);
    near(await toEnd(), 0, what);
    const top = await place();
    assert.ok(top > 2500, `${what}: ${top} is not far enough down the page.`);
  };

  const toSection = () =>
    page.evaluate(() =>
      document.querySelector<HTMLElement>('main a[href="#console"]')!.click(),
    );

  // A busy browser can report the same position twice mid-scroll. Check that
  // the console has reached its target before recording the position.
  const scrollEnd = async () => {
    const position = await page.evaluate(async () => {
      const until = performance.now() + 20_000;
      const box = (part: Element) => part.getBoundingClientRect();
      const atConsole = () => {
        // The live console takes the place of the server's copy when its code arrives.
        const target = document.getElementById("console")!;
        // On a wide screen the console is zoomed, and the space above it with it.
        const { scrollMarginTop } = getComputedStyle(target);
        const margin = parseFloat(scrollMarginTop) * target.currentCSSZoom;
        return Math.abs(box(target).top - margin) < 4;
      };
      // A whole second in one place, in which the page was drawn.
      for (let still = 0, last = -1; still < 10;) {
        if (performance.now() > until) return null;
        await new Promise((done) => setTimeout(done, 100));
        await new Promise((done) => requestAnimationFrame(done));
        still = last === scrollY && atConsole() ? still + 1 : 0;
        last = scrollY;
      }
      return scrollY;
    });
    assert.ok(
      position !== null,
      `${name}: 20 seconds after a section link, the page is at ${await place()} and not at rest in the section.`,
    );
    return position;
  };

  if (options.hasTouch) {
    // Opening a view must not pull us back to the console when we return from Privacy.
    await page.locator('main a[href="#console"]').first().tap();
    await scrollEnd();
    await scrollTop(1e6);
    await page.locator('footer a[href="/privacy"]').first().tap();
    await page.waitForURL(`${app.origin}/privacy`);
    await page.goBack();
    await home.waitFor();
    await page.waitForLoadState("networkidle");
    // The default console view can be shorter than the one we left.
    const bottom = await page.evaluate(
      () => document.documentElement.scrollHeight - innerHeight,
    );
    near(
      await place(),
      bottom,
      `${name}, back to the footer after opening the console`,
    );

    // Reviews centers the old view. The new finding must start below the top bar.
    await page
      .getByRole("link", {
        name: "People you remove can still see every order",
      })
      .tap();
    await scrollEnd();
    const preview = page.locator("#console");
    await preview
      .getByRole("heading", {
        name: "People you remove can still see every order",
      })
      .waitFor();
    const reviews = page.locator(".fixes");
    await reviews.scrollIntoViewIfNeeded();
    // A phone starts on the conversation. The code is one tab away, folded.
    await reviews.getByRole("tab", { name: "Files changed" }).tap();
    const code = reviews.locator("pre").first();
    assert.equal(await code.isVisible(), false);
    await reviews.getByRole("button", { name: "Show the code" }).tap();
    await code.waitFor();
    assert.match(
      await code.innerText(),
      /Nothing comes back when someone else saved first/,
    );
    await reviews.getByRole("tab", { name: "Conversation" }).tap();
    const finding = "Two people editing erase each other’s work";
    await reviews.getByRole("button", { name: finding, exact: true }).tap();
    await preview.getByRole("heading", { name: finding }).waitFor();
    near(
      await preview.evaluate((element) => element.getBoundingClientRect().top),
      72,
      `${name}, opening a finding from Reviews`,
    );
  }

  for (const link of ["Support", "Privacy", "Terms", "Blog"])
    for (const [round, start] of [
      "end",
      "middle",
      "section",
      "end",
      "still scrolling",
      "middle",
    ].entries()) {
      // Some rounds start on a fresh page, which still has parts to load.
      if (round % 3 === 0) {
        await page.goto(`${app.origin}/`);
        await home.waitFor();
      }
      if (start === "end") await scrollTop(1e6);
      else if (start === "middle") await scrollTop(2500);
      else {
        await scrollTop(0);
        // Leave during a smooth scroll. The immediate press after a jump is
        // a separate case below.
        if (start === "still scrolling")
          await page.evaluate(
            () =>
              new Promise<void>((done) =>
                requestAnimationFrame(() =>
                  requestAnimationFrame(() => done()),
                ),
              ),
          );
        await toSection();
      }
      if (start === "section") await scrollEnd();
      else await page.waitForTimeout(start === "still scrolling" ? 250 : 400);
      // The click can beat the first scroll event. Read the position at the
      // click, then follow any remaining motion until the homepage goes away.
      const lastPosition = await page.evaluateHandle(() => {
        const before = scrollY;
        let clicked: number | undefined;
        let press: MouseEvent | undefined;
        let top = before;
        const record = () => {
          if (document.querySelector("#product")) top = scrollY;
        };
        addEventListener(
          "click",
          (event) => {
            press = event;
            clicked = scrollY;
            record();
          },
          { capture: true, once: true },
        );
        addEventListener("scroll", record);
        return () => {
          removeEventListener("scroll", record);
          return {
            before,
            clicked,
            left: top,
            prevented: press?.defaultPrevented,
          };
        };
      });
      const moves =
        start === "still scrolling"
          ? await page.evaluateHandle(traceSectionLinks)
          : undefined;
      const what = `${name}, ${link} from ${start}, round ${round + 1}`;
      try {
        await leaveBy(link);
      } catch (error) {
        console.error(
          what,
          page.url(),
          errors,
          await lastPosition
            .evaluate((read) => read())
            .catch(() => "Document changed"),
        );
        throw error;
      }
      const { before, clicked, left } = await lastPosition.evaluate((read) =>
        read(),
      );
      await lastPosition.dispose();
      await page.waitForTimeout(round % 2 ? 400 : 100);
      assert.ok(clicked !== undefined, `${what}, no click recorded`);
      if (start !== "still scrolling") {
        near(clicked, before, `${what}, at the click`);
        near(left, clicked, `${what}, before leaving`);
      }
      const top = await place();
      const trace =
        moves && JSON.stringify(await moves.evaluate((stop) => stop()));
      await moves?.dispose();
      near(top, 0, `${what}, the top of the page ${trace ?? ""}`);
      await page.goBack();
      await home.waitFor();
      await page.waitForTimeout(500);
      if (start === "end") await backAtEnd(left, `${what}, back`);
      else near(await place(), left, `${what}, back`);
    }

  // The homepage's place must outlive the document that opened Support.
  await page.goto(`${app.origin}/`);
  await home.waitFor();
  await scrollTop(1e6);
  await page.waitForTimeout(400);
  const end = await place();
  assert.ok(end > 2500, `${name}: expected the end of the homepage`);
  await leaveBy("Support");
  await page.reload();
  await page.waitForTimeout(700);
  await page.goBack();
  await page.waitForURL(`${app.origin}/`);
  await home.waitFor();
  await page.waitForTimeout(500);
  await backAtEnd(end, `${name}, back after reloading Support`);

  // Someone scrolls on while the next page is still on its way.
  let arrive!: () => void;
  const arrived = new Promise<void>((resolve) => (arrive = resolve));
  await page.route(/\/support\?_rsc=/, async (route) => {
    await arrived;
    await route.continue();
  });
  await page.goto(`${app.origin}/`);
  await home.waitFor();
  await scrollTop(500);
  await page.waitForTimeout(400);
  await follow("Support");
  await page.waitForTimeout(700);
  assert.equal(new URL(page.url()).pathname, "/");
  await page.evaluate(
    () =>
      new Promise<void>((done) => {
        addEventListener("scroll", () => done(), { once: true });
        scrollTo({ top: 1100, behavior: "instant" });
      }),
  );
  arrive();
  await page.waitForURL("**/support");
  await page.waitForTimeout(300);
  await page.goBack();
  await home.waitFor();
  await page.waitForTimeout(500);
  near(await place(), 1100, `${name}, back to where a late scroll ended`);
  await page.unroute(/\/support\?_rsc=/);

  // The same when the scroll never rests and the next page takes long. The place changes with every
  // frame then, more often than a browser lets a page change its history.
  let arriveLate!: () => void;
  const late = new Promise<void>((resolve) => (arriveLate = resolve));
  await page.route(/\/support\?_rsc=/, async (route) => {
    await late;
    await route.continue();
  });
  await page.goto(`${app.origin}/`);
  await home.waitFor();
  await scrollTop(500);
  await page.waitForTimeout(400);
  await follow("Support");
  await page.evaluate(() => {
    let last = 0;
    const seen = () => {
      if (location.pathname === "/") last = scrollY;
    };
    addEventListener("scroll", seen);
    Object.assign(window, { lastPlace: () => last });
    requestAnimationFrame(function on() {
      if (location.pathname !== "/") return;
      scrollBy({ top: 3, behavior: "instant" });
      requestAnimationFrame(on);
    });
  });
  // Longer than the five seconds after which the place was once saved late.
  await page.waitForTimeout(5500);
  arriveLate();
  await page.waitForURL("**/support");
  await page.waitForTimeout(300);
  const lastPlace = await page.evaluate(() =>
    (window as unknown as { lastPlace: () => number }).lastPlace(),
  );
  assert.ok(lastPlace > 500, "It scrolled on.");
  await page.goBack();
  await home.waitFor();
  await page.waitForTimeout(500);
  near(await place(), lastPlace, `${name}, back to where a long scroll was`);
  await page.unroute(/\/support\?_rsc=/);

  // A link opened in another tab leaves this page as it is. Its saves must not use up the few that
  // Safari allows before the next link.
  await page.goto(`${app.origin}/`);
  await home.waitFor();
  await scrollTop(300);
  await page.waitForTimeout(400);
  await page.evaluate(() => {
    const link = [...document.querySelectorAll("a")].findLast(
      (link) => link.textContent.trim() === "Blog",
    )!;
    // Only what this page does with the press, without a new tab.
    addEventListener("click", (event) => event.preventDefault(), {
      once: true,
    });
    link.dispatchEvent(
      new MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        metaKey: true,
        ctrlKey: true,
      }),
    );
  });
  const far = await page.evaluate(async () => {
    for (let frame = 0; frame < 130; frame++) {
      scrollBy({ top: 12, behavior: "instant" });
      await new Promise((done) => requestAnimationFrame(done));
    }
    return scrollY;
  });
  await leaveBy("Blog");
  await page.waitForTimeout(300);
  await page.goBack();
  await home.waitFor();
  await page.waitForTimeout(500);
  near(await place(), far, `${name}, back after a link in another tab`);

  // A reload can put the page back before the scroll listener starts.
  await page.goto(`${app.origin}/`);
  await home.waitFor();
  await scrollTop(3000);
  await page.reload({ waitUntil: "networkidle" });
  near(await place(), 3000, `${name}, restored on reload`);
  const start = await page.evaluate(() => {
    document.querySelector<HTMLElement>('main a[href="#console"]')!.click();
    return scrollY;
  });
  near(start, 3000, `${name}, glide after reload`);
  await scrollEnd();

  // A link to a section is a step of its own, and Back from it doesn't reload.
  await page.goto(`${app.origin}/`);
  await home.waitFor();
  await page.waitForTimeout(400);
  const trace = await page.evaluateHandle(traceSectionLinks);
  let section: number;
  try {
    await scrollTop(200);
    await page.waitForTimeout(200);
    await toSection();
    section = await scrollEnd();
    // The same link works again after the visitor scrolls on.
    await scrollTop(section + 700);
    await page.waitForTimeout(200);
    await toSection();
    await page.waitForTimeout(100);
    await scrollEnd();
    near(await place(), section, `${name}, the same section again`);

    // A jump and a press can reach Chrome before it paints another frame.
    await scrollTop(200);
    await toSection();
    near(await scrollEnd(), section, `${name}, immediately after a jump`);

    // Focusing the link brings it into view. Enter must win over that move.
    await page.locator('main a[href="#console"]').first().focus();
    await page.keyboard.press("Enter");
    near(await scrollEnd(), section, `${name}, Enter after focus`);
  } catch (error) {
    console.error(name, JSON.stringify(await trace.evaluate((stop) => stop())));
    throw error;
  }
  await trace.evaluate((stop) => {
    stop();
  });
  await trace.dispose();
  await page.evaluate(() => Object.assign(window, { sameDocument: true }));
  await leaveBy("Privacy");
  await page.goBack();
  await home.waitFor();
  await page.waitForTimeout(900);
  near(await place(), section, `${name}, back to a section`);
  await page.goBack();
  await page.waitForTimeout(900);
  near(await place(), 200, `${name}, back from a section`);
  assert.ok(await page.evaluate(() => "sameDocument" in window));

  await page.goForward();
  await page.waitForURL(`${app.origin}/#console`);
  near(await scrollEnd(), section, `${name}, forward to a section`);
  await page.goBack();
  await page.waitForURL(`${app.origin}/`);
  assert.ok(await page.evaluate(() => "sameDocument" in window));

  // Forward keeps the other page's place, and a page opened from a link starts
  // at its top.
  await leaveBy("Privacy");
  await page.waitForTimeout(700);
  assert.equal(await place(), 0);
  await scrollTop(700);
  await page.waitForTimeout(400);
  await page.goBack();
  await home.waitFor();
  await page.goForward();
  await page.waitForURL(`${app.origin}/privacy`);
  await page.waitForTimeout(900);
  near(await place(), 700, `${name}, forward`);

  // Sign-in has its own history listener and opens outside the public layout.
  await page.goto(`${app.origin}/`);
  await home.waitFor();
  await scrollTop(2500);
  const menu = page.getByRole("button", { name: "Menu" });
  if (await menu.isVisible()) await menu.click();
  await page
    .getByRole("banner")
    .getByRole("link", { name: "Sign in", exact: true })
    .click();
  await page.waitForURL(`${app.origin}/sign-in`);
  await page.getByRole("heading", { name: "Sign in to Lux" }).waitFor();
  await page.goBack();
  await home.waitFor();
  await page.waitForFunction(() => Math.abs(scrollY - 2500) < 4);
  near(await place(), 2500, `${name}, back from sign-in`);

  // A link followed while Back is still loading opens its page at the top.
  await page.goto(`${app.origin}/`);
  await home.waitFor();
  await page.waitForTimeout(400);
  await scrollTop(1e6);
  await page.waitForTimeout(200);
  await leaveBy("Privacy");
  // After a reload the browser has only this page, so Back has to load.
  await page.reload();
  await page.waitForTimeout(700);
  await page.route(/_rsc/, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 700));
    await route.continue().catch(() => {});
  });
  await page.evaluate(() => history.back());
  await page.waitForTimeout(150);
  await follow("Terms");
  await page.waitForURL(`${app.origin}/terms`);
  await page.waitForTimeout(1200);
  near(await place(), 0, `${name}, a link followed during Back`);
  await page.unrouteAll({ behavior: "ignoreErrors" });
  assert.deepEqual(errors, []);
  await context.close();
  checks.push(`${name}: Back and Forward keep the visitor's place`);
}

try {
  const results = await Promise.allSettled([
    ...(engine === "chrome"
      ? [earlySectionLink(), slowReload(phone), slowReload(desktop)]
      : []),
    headingLinks(),
    footerStays("phone", phone),
    footerStays("desktop", desktop),
    goingBack("phone", phone),
    goingBack("desktop", desktop),
  ]);
  // On their own, so other work doesn't change how far a scroll has come.
  if (otherBrowser)
    results.push(
      ...(await Promise.allSettled([
        goingBack("phone in Firefox", phone, otherBrowser),
        goingBack("desktop in Firefox", desktop, otherBrowser),
      ])),
    );
  const failed = results.flatMap((result) =>
    result.status === "rejected" ? [result.reason] : [],
  );
  for (const check of checks) console.log(`Passed: ${check}`);
  if (failed.length) throw new AggregateError(failed, "Some checks failed");
} finally {
  await Promise.all([browser.close(), otherBrowser?.close()]);
  app.close();
}
