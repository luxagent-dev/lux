// Failure cases: the empty Fixes page keeps filters that do nothing, a bare
// host is rejected instead of being completed to https, an invalid address
// loses focus or starts a plan, the instructions are asked for before the address
// is checked, Skip sends typed instructions, Continue drops them,
// the plan review is skipped, the page keeps showing the first
// test after an agent exists, and the layout breaks at phone width or in
// either color scheme, the setup doesn't start on the title's edge or touches a
// side, or clicking the example card gives no feedback. All
// requests use an offline fixture.
import { saveElementPicture } from "./element-picture.ts";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Page } from "playwright";
import { createLux } from "./local-server.ts";
import { checkPage } from "./ui-audit.ts";
import { reviewBoxlessControlContrast } from "./ui-contrast.ts";

const directory = await mkdtemp(join(tmpdir(), "lux-first-test-"));
const output = "test-results/pair-first-test-head";
await mkdir(output, { recursive: true });
await rm(join(output, "receipt.json"), { force: true });
const app = await createLux({ directory, worker: false, port: 0 });
const browser = await chromium.launch(
  process.platform === "darwin" ? { channel: "chrome" } : {},
);
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
const reports: unknown[] = [];
const checks: unknown[] = [];

const heading = (page: Page) =>
  page.getByRole("heading", {
    name: "Lux finds bugs on your app while you sleep",
    exact: true,
  });

/** The setup starts where the title does, with that space on the right too. */
async function sides(page: Page, state: string) {
  const { title, parts } = await page.evaluate(() => {
    const pane = document
      .querySelector(".finding-inbox")!
      .getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(document.querySelector(".finding-inbox h1")!);
    return {
      title: range.getBoundingClientRect().left - pane.left,
      parts: [
        ".first-test-intro",
        ".first-test-field",
        ".first-test-form .form-error",
        ".first-test-card",
      ].flatMap((name) => {
        const part = document.querySelector(name)?.getBoundingClientRect();
        return part
          ? [
              {
                name,
                left: part.left - pane.left,
                right: pane.right - part.right,
              },
            ]
          : [];
      }),
    };
  });
  const what = `${page.viewportSize()!.width}, ${state}: ${JSON.stringify({ title, parts })}`;
  assert(title > 0 && parts.length >= 3, what);
  for (const { left, right } of parts)
    assert(Math.abs(left - title) <= 1 && right >= title - 1, what);
  assert.equal(
    await page.evaluate(
      () =>
        [
          ...document.querySelectorAll<HTMLElement>(".first-test-card *"),
        ].filter(
          (element) =>
            element.getBoundingClientRect().right >
            element.closest(".first-test-card")!.getBoundingClientRect().right,
        ).length,
    ),
    0,
    `${what}: the example runs out of its card`,
  );
}

async function audit(
  page: Page,
  name: string,
  width: number,
  colorScheme: string,
) {
  await page.mouse.move(0, 0);
  const report = await checkPage(page, policy);
  const contrastProof = await reviewBoxlessControlContrast(
    page,
    report.findings,
  );
  reports.push({ width, colorScheme, state: name, ...report, contrastProof });
  await writeFile(`${output}/ui.json`, JSON.stringify(reports, null, 2));
  const proved = new Set(contrastProof.map((proof) => proof.selector));
  assert.deepEqual(
    report.findings.filter((finding) => !proved.has(finding.selector)),
    [],
  );
  await page.screenshot({
    path: `${output}/${width}-${colorScheme}-${name}.png`,
    fullPage: true,
  });
}

try {
  // Layout and validation at each width and scheme, before any agent exists.
  for (const [width, colorScheme] of [
    [1440, "dark"],
    [1440, "light"],
    [390, "dark"],
    [390, "light"],
  ] as const) {
    const page = await browser.newPage({
      viewport: { width, height: width <= 390 ? 844 : 900 },
      colorScheme,
      hasTouch: width <= 390,
      deviceScaleFactor: 2,
      reducedMotion: "reduce",
    });
    page.setDefaultTimeout(10000);
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    let plans = 0;
    await page.route("**/api/quickstart/plan", async (route) => {
      plans++;
      await route.continue();
    });
    try {
      await page.goto(app.origin + "/#findings");
      await heading(page).waitFor();
      assert.equal(await page.locator(".finding-list-row").count(), 0);
      assert.equal(await page.locator("#first-test-task").count(), 0);
      await sides(page, "empty");
      await audit(page, "empty", width, colorScheme);

      // The label covers the card, so it gets a screenshot instead of the
      // audit, which cannot measure text under an overlay.
      await page.locator(".first-test-shot-play").click();
      const note = page
        .getByRole("status")
        .getByText("Just an example. Start a test to see real fixes.");
      await note.waitFor();
      await page.screenshot({
        path: `${output}/${width}-${colorScheme}-example.png`,
        fullPage: true,
      });
      await note.waitFor({ state: "detached" });

      await page.getByLabel("App address").fill("not an address");
      await page.getByRole("button", { name: "Start testing" }).click();
      await page
        .getByText("Enter an address like https://staging.example.com.")
        .waitFor();
      assert.equal(
        await page.evaluate(() => document.activeElement?.id),
        "first-test-url",
      );
      assert.equal(plans, 0);
      await sides(page, "invalid");
      await audit(page, "invalid", width, colorScheme);

      await page.getByLabel("App address").fill("staging.example.test");
      await page.getByRole("button", { name: "Start testing" }).click();
      await page
        .getByRole("dialog", { name: "What should Lux test?" })
        .waitFor();
      assert.equal(
        await page.evaluate(() => document.activeElement?.id),
        "first-test-task",
      );
      assert.equal(plans, 0);
      await audit(page, "instructions", width, colorScheme);
      assert.deepEqual(errors, []);
      checks.push({ width, colorScheme, passed: true });
    } finally {
      await page.close();
    }
  }

  // The other widths, and the narrow list beside a finding.
  for (const [width, beside] of [
    [1024, false],
    [320, false],
    [1440, true],
    [1024, true],
  ] as const) {
    const page = await browser.newPage({ viewport: { width, height: 844 } });
    page.setDefaultTimeout(10000);
    await page.goto(
      `${app.origin}/#${beside ? `finding/${crypto.randomUUID()}` : "findings"}`,
    );
    await heading(page).waitFor();
    if (beside)
      await page.getByText("Finding not found", { exact: true }).waitFor();
    await sides(page, beside ? "beside a finding" : "empty");
    await page.close();
  }

  // The full path: address and instructions, plan review, approval.
  const page = await browser.newPage({
    viewport: { width: 1440, height: 900 },
    colorScheme: "dark",
    deviceScaleFactor: 2,
    reducedMotion: "reduce",
  });
  page.setDefaultTimeout(10000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const prompts: string[] = [];
  await page.route("**/api/quickstart/plan", async (route) => {
    prompts.push(JSON.parse(route.request().postData() || "{}").prompt);
    await route.continue();
  });
  try {
    await page.goto(app.origin + "/#findings");
    await heading(page).waitFor();
    await page.getByLabel("App address").fill("staging.example.test");
    await page.getByLabel("App address").press("Enter");
    const ask = page.getByRole("dialog", { name: "What should Lux test?" });
    await ask.waitFor();
    assert.equal(
      await ask.getByRole("button", { name: "Continue" }).isDisabled(),
      true,
    );
    await ask
      .getByLabel("Instructions")
      .fill("Check that a returning customer can check out.");
    // Skipping must keep typed instructions out of the plan.
    const frame = async (dialog: typeof ask) => {
      const box = (await dialog.boundingBox())!;
      return {
        x: Math.round(box.x),
        y: Math.round(box.y),
        width: Math.round(box.width),
      };
    };
    const asked = await frame(ask);
    await ask.getByRole("button", { name: "Skip" }).click();
    const review = page.getByRole("dialog", { name: "Review test plan" });
    await review.waitFor();
    // Moving from the question to the plan keeps the dialog in place.
    assert.deepEqual(await frame(review), asked);
    // Name and Task read as the same kind of label.
    const labelStyle = (label: ReturnType<typeof review.getByText>) =>
      label.evaluate((node) => {
        const style = getComputedStyle(node);
        return [style.fontSize, style.fontWeight, style.color].join(" ");
      });
    assert.equal(
      await labelStyle(review.getByText("Task", { exact: true })),
      await labelStyle(review.getByText("Name", { exact: true })),
    );
    assert.deepEqual(prompts, ["https://staging.example.test"]);
    assert(
      (await review.innerText()).includes("staging.example.test"),
      "The review names the site.",
    );
    await review.getByRole("button", { name: "Cancel" }).click();
    await review.waitFor({ state: "detached" });
    assert.equal(app.store.list("agent").length, 0);

    await page.getByRole("button", { name: "Start testing" }).click();
    await ask.getByRole("button", { name: "Continue" }).click();
    await review.waitFor();
    assert.equal(
      prompts[1],
      "https://staging.example.test Check that a returning customer can check out.",
    );
    assert(
      (await review.innerText()).includes(
        "Check that a returning customer can check out.",
      ),
      "The review shows the instructions.",
    );
    // The plan's cost and time limits read as limits, as on the agent page.
    assert.match(await review.innerText(), /Limits\s*\$2\.50 or 2 hours/);
    assert.doesNotMatch(await review.innerText(), /Stops at/);
    await saveElementPicture(review, `${output}/1440-dark-review.png`);
    await review.getByRole("button", { name: "Start run" }).click();
    await review.waitFor({ state: "detached" });
    const agents = app.store.list("agent");
    assert.equal(agents.length, 1);
    // The site is saved on the project, so the task holds only the instructions.
    assert.equal(
      agents[0]!.task,
      "Check that a returning customer can check out.",
    );
    await page.goto(app.origin + "/#findings");
    await page.locator(".finding-inbox").waitFor();
    await page.locator("[data-bug-feed-empty]").waitFor();
    assert.equal(await heading(page).count(), 0);
    assert.deepEqual(errors, []);
    checks.push({ flow: "plan-review-approve", passed: true });
  } finally {
    await page.close();
  }

  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify(
      {
        passed: true,
        command:
          "node --import ./test/offline-openai.ts test/first-test-browser.ts",
        synthetic: true,
        noPaidCalls: true,
        scenarios: [
          "empty-page-hides-fix-filters",
          "invalid-address-keeps-focus-and-sends-nothing",
          "bare-host-completed-to-https",
          "instructions-asked-after-address",
          "skip-sends-only-the-address",
          "example-card-says-it-is-an-example",
          "plan-review-before-run",
          "approval-creates-one-agent",
          "first-test-gone-after-agent-exists",
        ],
        checks,
      },
      null,
      2,
    ),
  );
} finally {
  await browser.close();
  await app.close();
  await rm(directory, { recursive: true, force: true });
}
