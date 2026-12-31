// Failure cases: a Claude agent without a saved key opens the key dialog
// instead of offering Lux credits, the run starts without paymentMethod
// prepaid, a short balance hides how to buy credits, the purchase sends the
// wrong amount or skips Stripe, the return from Stripe shows no result,
// switching to your own key keeps sending credits, an OpenAI agent is offered
// credits without a change to Claude, the key dialog asks for a separate alias or drops accented
// letters from it, a window opens with a big or outlined close button, or with
// no visible focus after the keyboard opened it, a long title pushes that
// button out, a window has uneven space or text, and the dialogs break at
// phone width or in either color scheme.
// Real app and dialogs; hosted account, billing and run responses are
// intercepted, so no provider, Stripe or run work starts.
// Evidence: test-results/credit-start/*.png, requests.json and ui.json.
import { releaseCases } from "../scripts/test-cases.mjs";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Page } from "playwright";
import { createLux } from "./local-server.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { checkPage } from "./ui-audit.ts";
import { reviewUnmeasuredContrast } from "./ui-contrast.ts";
import { evenShapes, evenText, spaceBetween } from "./window-text.ts";

const output = "test-results/credit-start";
await rm(output, { recursive: true, force: true });
await mkdir(output, { recursive: true });
const directory = await mkdtemp(join(tmpdir(), "lux-credit-start-"));
const app = await createLux({ directory, worker: false, port: 0 });
const browser = await chromium.launch(
  process.platform === "darwin" ? { channel: "chrome" } : {},
);
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
const reports: unknown[] = [];
const requests: {
  width: number;
  theme: string;
  path: string;
  body: unknown;
}[] = [];

const project = app.store.insert(
  "project",
  projectSchema.parse({ name: "Shop", origin: "https://shop.example.test" }),
);
const agent = (name: string, model: string) =>
  app.store.insert(
    "agent",
    agentSchema.parse({
      projectId: project.id,
      name,
      task: "Buy a product as a new customer and check the order total.",
      maxMinutes: 15,
      maxCostCents: 200,
      model,
    }),
  );
const claude = agent("Checkout on Claude", "claude-sonnet-5-5");
const openai = agent("Checkout on GPT", "gpt-6-luna");

async function audit(page: Page, state: string, width: number, theme: string) {
  await page.mouse.move(0, 0);
  const report = await checkPage(page, policy);
  const contrast = await reviewUnmeasuredContrast(page, report.findings);
  reports.push({ width, theme, state, ...report, contrast });
  await writeFile(`${output}/ui.json`, JSON.stringify(reports, null, 2));
  assert.deepEqual(
    report.findings.filter(
      (f) => !(f.rule === "text-contrast" && f.status === "unresolved"),
    ),
    [],
    `${state} at ${width}px ${theme}`,
  );
  await page.screenshot({
    path: `${output}/${width}-${theme}-${state}.png`,
    fullPage: false,
  });
}

// The way back from Stripe opens this window without a key or a press. The
// close button must be small and quiet, and still easy to tap and to find by
// keyboard.
async function closeButton(page: Page, id: string, width: number) {
  const read = () =>
    page.evaluate((id) => {
      const frame = document.getElementById(id)!;
      const button = frame.querySelector(".dialog-close")!;
      const box = button.getBoundingClientRect();
      const middle = box.top + box.height / 2;
      const text = document.createRange();
      text.selectNodeContents(frame.querySelector("h2")!);
      const title = text.getClientRects()[0]!;
      const help = document.getElementById(
        button.getAttribute("aria-describedby")!,
      )!;
      let tap = 0;
      for (let x = box.left - 20; x < box.right + 20; x++)
        if (button.contains(document.elementFromPoint(x, middle))) tap++;
      return {
        box: [box.left, box.top, box.width, box.height],
        tap,
        offTitle: Math.abs(middle - title.top - title.height / 2),
        offEdge: Math.abs(
          frame.querySelector(".dialog-heading")!.getBoundingClientRect()
            .right -
            24 -
            button.querySelector("path")!.getBoundingClientRect().right,
        ),
        outline: getComputedStyle(button).outlineStyle,
        help: help.checkVisibility(),
      };
    }, id);
  const opened = await read();
  assert.ok(opened.box[2]! <= 32 && opened.box[3]! <= 32, "A small square.");
  assert.ok(opened.tap >= (width === 390 ? 43 : 28), `Tap: ${opened.tap}`);
  assert.ok(opened.offTitle <= 1, `Off the title by ${opened.offTitle}`);
  assert.ok(opened.offEdge <= 1.5, `Off the edge by ${opened.offEdge}`);
  assert.equal(opened.outline, "none", "No outline before the keyboard.");
  assert.equal(opened.help, false, 'No "Close" label before the keyboard.');
  // Shift and Tab first: it must stay in the window.
  await page.keyboard.press("Shift+Tab");
  assert.ok(
    await page.evaluate((id) => document.activeElement?.closest(`#${id}`), id),
    "Focus left the window.",
  );
  await page.keyboard.press("Tab");
  const focused = await read();
  assert.equal(focused.outline, "solid");
  assert.equal(focused.help, true);
  assert.deepEqual(focused.box, opened.box, "The button moved.");
  // A long address in a title breaks, and leaves the button where it was.
  const long = await page.evaluate((id) => {
    const frame = document.getElementById(id)!;
    const title = frame.querySelector("h2")!;
    const text = title.textContent;
    title.textContent = `Remove ${"averylongname".repeat(5)}@example.test?`;
    const { left, right } = frame
      .querySelector(".dialog-close")!
      .getBoundingClientRect();
    const fits =
      title.scrollWidth <= title.clientWidth &&
      frame.scrollWidth <= frame.clientWidth &&
      title.getBoundingClientRect().right <= left;
    title.textContent = text;
    return { left, right, fits };
  }, id);
  assert.ok(long.fits, "A long title runs out of the window.");
  assert.equal(long.left, opened.box[0], "A long title moved the button.");
}

// Each opening of a window must ask again whether the keyboard was used.
async function openingFocus(page: Page) {
  const open = page.getByRole("button", { name: "Test an app", exact: true });
  const create = page.locator("#new-agent");
  const frame = page.locator("#quickstart-create");
  const button = frame.locator(".dialog-close");
  const opened = async (keyboard: boolean) => {
    await frame.waitFor();
    // The dialog takes the focus on the next frame.
    await page.waitForFunction(
      () => !!document.activeElement?.closest(".lux-dialog"),
    );
    const { focus, name, outline, help } = await button.evaluate((element) => {
      const active = document.activeElement!;
      return {
        focus: active === element ? "button" : active.getAttribute("role"),
        name: document.getElementById(
          active.getAttribute("aria-labelledby") ?? "",
        )?.textContent,
        outline: getComputedStyle(element).outlineStyle,
        help: document
          .getElementById(element.getAttribute("aria-describedby")!)!
          .checkVisibility(),
      };
    });
    assert.deepEqual(
      { focus, outline, help },
      keyboard
        ? { focus: "button", outline: "solid", help: true }
        : { focus: "dialog", outline: "none", help: false },
    );
    if (!keyboard) assert.equal(name, "Test an app");
  };
  const close = async () => {
    await page.keyboard.press("Escape");
    await frame.waitFor({ state: "detached" });
  };
  await create.waitFor();
  for (const keyboard of [true, false, true]) {
    await create.click();
    await open.waitFor();
    if (keyboard) {
      await open.focus();
      await page.keyboard.press("Enter");
    } else await open.click();
    await opened(keyboard);
    await close();
  }
  // Shift alone is not the keyboard. Command and Tab, to leave the browser,
  // also sends only its first key.
  await page.mouse.click(2, 2);
  await create.click();
  await open.waitFor();
  await page.keyboard.press("Shift");
  await open.evaluate((button: HTMLElement) => button.click());
  await opened(false);
  await close();
  // An example goes away when it is chosen. A second Enter must not close the
  // window or lose the text.
  await create.click();
  await open.waitFor();
  await open.focus();
  await page.keyboard.press("Enter");
  await opened(true);
  const example = frame.getByRole("group", { name: "Examples" });
  const chosen = await example.getByRole("button").first().innerText();
  await example.getByRole("button").first().focus();
  await page.keyboard.press("Enter");
  await example.waitFor({ state: "detached" });
  await page.keyboard.press("Enter");
  const prompt = frame.getByLabel("What should Lux test?");
  assert.equal((await prompt.inputValue()).trim(), chosen);
  assert.ok(await prompt.evaluate((el) => el === document.activeElement));
  await prompt.fill("");
  await close();
}

try {
  for (const [width, theme] of releaseCases([1440, 390], [
    "dark",
    "light",
  ] as const)) {
    const context = await browser.newContext({
      viewport: { width, height: width === 390 ? 844 : 1000 },
      colorScheme: theme,
      hasTouch: width === 390,
      isMobile: width === 390,
      deviceScaleFactor: 2,
      reducedMotion: "reduce",
    });
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    let balanceCents = 100;
    const record = (path: string, body: unknown) =>
      requests.push({ width, theme, path, body });
    await page.route("**/api/state*", async (route) => {
      const response = await route.fetch();
      await route.fulfill({
        json: {
          ...(await response.json()),
          hosted: true,
          ready: true,
          prepaid: true,
          keyPresent: false,
          billingKeys: [],
          providerKeys: {
            openai: { configured: false, validated: false },
            anthropic: { configured: false, validated: false },
            google: { configured: false, validated: false },
          },
        },
      });
    });
    await page.route("**/api/account", (route) =>
      route.fulfill({
        json: {
          limits: { concurrent_runs: 2, monthly_cents: 300 },
          allowance: { concurrent_runs: 2, monthly_cents: 300 },
          usedCents: 0,
          reservedCents: 0,
          evidenceRetention: { days: 30 },
        },
      }),
    );
    await page.route("**/api/tests", (route) => route.fulfill({ json: [] }));
    await page.route("**/api/account/provider-keys", (route) =>
      route.fulfill({ json: { keys: [] } }),
    );
    await page.route("**/api/agents/*/preflight", async (route) => {
      const body = route.request().postDataJSON();
      record("preflight", body);
      const needed = 200;
      const credits = body.paymentMethod === "prepaid";
      const enough = balanceCents >= needed;
      const checks = credits
        ? [
            {
              label: "Credits",
              status: enough ? "pass" : "fail",
              detail: enough
                ? `This run holds $2.00 of your $${(balanceCents / 100).toFixed(2)} in credits. Lux refunds what it doesn't use.`
                : `This run needs $2.00 in credits. You have $${(balanceCents / 100).toFixed(2)}. Buy credits or lower the cost limit.`,
            },
          ]
        : [
            {
              label: "Model access",
              status: "fail",
              detail:
                'Anthropic billing key "default" is unavailable. Choose a saved, validated key in account settings.',
            },
          ];
      await route.fulfill({
        json: {
          ready: credits && enough,
          model: "claude-sonnet-5-5",
          checks,
          reservation: { minutes: 25, actions: 200, maxCostCents: needed },
        },
      });
    });
    await page.route("**/api/agents/*/runs", async (route) => {
      record("runs", route.request().postDataJSON());
      await route.fulfill({
        status: 202,
        json: { queued: true, agentId: claude.id },
      });
    });
    await page.route("**/api/account/billing", (route) =>
      route.fulfill({
        json: {
          enabled: true,
          currency: "usd",
          markupPercent: 30,
          minimumCents: 100,
          maximumCents: 50000,
          availableUsdMicros: balanceCents * 10000,
          paymentBlocked: false,
          purchases:
            balanceCents > 100
              ? [{ id: "p2", amount_cents: 2500, state: "paid" }]
              : [],
        },
      }),
    );
    await page.route("**/api/account/billing/checkout", async (route) => {
      const body = route.request().postDataJSON();
      record("checkout", body);
      balanceCents += body.amountCents;
      // Stripe returns the person to Lux after payment.
      await route.fulfill({
        json: { url: `${app.origin}/?billing=success` },
      });
    });

    await page.goto(`${app.origin}/#agents`);
    await openingFocus(page);

    const runNow = async (id: string) => {
      await page.goto(`${app.origin}/#agent/${id}`);
      await page
        .getByRole("heading", { name: "Configuration", exact: true })
        .waitFor();
      await page.getByRole("button", { name: "Run now" }).first().click();
    };
    const preflight = page.locator("#preflight-dialog");
    const payWith = page.getByLabel("Pay with", { exact: true });

    // An OpenAI agent without a key offers Claude or a key. Credits can't pay
    // for it as it is.
    const before = requests.length;
    await runNow(openai.id);
    const offer = page.getByRole("dialog", {
      name: "Use Claude with Lux credits?",
    });
    await offer.getByText("needs an OpenAI key").waitFor();
    await audit(page, "switch-model", width, theme);
    await offer.getByRole("button", { name: "Add OpenAI key" }).click();
    await offer.waitFor({ state: "detached" });
    const keys = page.getByRole("dialog", { name: "AI provider keys" });
    await keys.waitFor();
    assert.equal(requests.length, before, "No run check without a key.");
    // One name field: Lux derives the API alias from it, keeping accented
    // letters, instead of asking for a second name.
    await keys.getByLabel("Key name", { exact: true }).fill("Work Ünïcode key");
    await keys
      .getByText("API alias: work-unicode-key", { exact: true })
      .waitFor();
    assert.equal(await keys.getByLabel("Key alias").count(), 0);
    await page.keyboard.press("Escape");

    // A Claude agent without a key starts with Lux credits selected.
    await runNow(claude.id);
    await preflight.getByText("Cannot start run").waitFor();
    assert.equal(await payWith.inputValue(), "prepaid");
    await preflight.getByText("This run needs $2.00 in credits.").waitFor();
    assert.deepEqual(requests.at(-1), {
      width,
      theme,
      path: "preflight",
      body: { paymentMethod: "prepaid" },
    });
    await evenText(page, "preflight-dialog");
    await audit(page, "short", width, theme);

    // Buy credits through Stripe checkout and come back.
    await preflight.getByRole("button", { name: "Buy credits" }).click();
    const billing = page.locator("#billing-dialog");
    await billing.getByText("Balance: $1.00").waitFor();
    await billing.getByLabel("Amount in dollars").fill("25");
    await audit(page, "buy", width, theme);
    await billing.getByRole("button", { name: "Buy credits" }).click();
    await page.waitForURL((url) => !url.search.includes("billing"));
    await billing.getByText("Payment received.").waitFor();
    await billing.getByText("Balance: $26.00").waitFor();
    assert.deepEqual(
      requests.filter((r) => r.path === "checkout").at(-1)?.body,
      { amountCents: 2500 },
    );
    await closeButton(page, "billing-dialog", width);
    await evenText(page, "billing-dialog");
    // The notice, then 12px, then the balance.
    assert.equal(
      await spaceBetween(
        page,
        "#billing-dialog .dialog-body > :first-child",
        "#credit-balance",
      ),
      12,
    );
    await evenShapes(page);
    await audit(page, "paid", width, theme);
    await billing.getByRole("button", { name: "Close" }).first().click();

    // With enough credits the run is ready and starts on credits.
    await runNow(claude.id);
    await preflight.getByText("This run holds $2.00").waitFor();
    await audit(page, "ready", width, theme);
    // Your own key is still a choice, and it stops sending credits.
    await payWith.selectOption("customer_key");
    await preflight.getByText(/billing key "default" is unavailable/).waitFor();
    assert.deepEqual(requests.at(-1)?.body, {});
    await payWith.selectOption("prepaid");
    await preflight.getByText("This run holds $2.00").waitFor();
    await page.locator("#confirm-start").click();
    await preflight.waitFor({ state: "hidden" });
    assert.deepEqual(requests.at(-1), {
      width,
      theme,
      path: "runs",
      body: { paymentMethod: "prepaid" },
    });
    assert.deepEqual(errors, []);
    // A state refresh may still be in flight when the page closes.
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await context.close();
  }
  await writeFile(`${output}/requests.json`, JSON.stringify(requests, null, 2));
  console.log(
    `Credit start browser checks passed: ${reports.length} audited states, ${requests.length} intercepted requests.`,
  );
} finally {
  await browser.close();
  await app.close();
  await rm(directory, { recursive: true, force: true });
}
