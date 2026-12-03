import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { chromium, type Page } from "playwright";
import policy from "../ui-policy.json" with { type: "json" };
import { checkPage } from "./ui-audit.ts";
import { reviewUnmeasuredContrast } from "./ui-contrast.ts";

const browser = await chromium.launch();
const url = process.env.LUX_HOME_URL || "http://localhost:3000/home";
const artifacts = process.env.LUX_HOME_ARTIFACTS || "test-results/homepage";
await mkdir(artifacts, { recursive: true });

const audit = async (page: Page, name: string) => {
  const report = await checkPage(page, policy);
  // Decorative layers behind the text stop automatic measurement. Prove those
  // cases from the opaque background the text actually sits on.
  const contrastProof = await reviewUnmeasuredContrast(page, report.findings);
  await writeFile(
    `${artifacts}/${name}-lintapple.json`,
    JSON.stringify({ ...report, contrastProof }, null, 2),
  );
  const measured = new Set(contrastProof.map((item) => item.selector));
  assert.deepEqual(
    report.findings.filter((item) => !measured.has(item.selector)),
    [],
    name,
  );
};

try {
  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 390, height: 844 },
  ]) {
    const name = String(viewport.width);
    const page = await browser.newPage({ viewport });
    const externalRequests: string[] = [];
    page.on("request", (request) => {
      if (request.url().includes("example.com"))
        externalRequests.push(request.url());
    });
    await page.clock.install();
    await page.goto(url);

    // The header leads to sign-up and pricing.
    assert.equal(
      await page
        .getByRole("link", { name: "Create an agent" })
        .first()
        .getAttribute("href"),
      "/sign-up",
    );
    assert(
      await page
        .getByRole("heading", { level: 1, name: "Find bugs in your web app." })
        .isVisible(),
    );
    for (const target of [page.locator("html"), page.locator("#demo")])
      assert(
        await target.evaluate(
          (element) => element.scrollWidth <= element.clientWidth,
        ),
        `${name}: no horizontal overflow`,
      );

    // The workspace opens on Fixes, like the real app.
    const demo = page.locator("#demo");
    const nav = demo.getByRole("navigation", { name: "Example workspace" });
    assert.equal(
      await nav
        .getByRole("button", { name: "Fixes" })
        .getAttribute("aria-current"),
      "page",
    );
    const feed = demo.getByRole("region", { name: "Fixes" });
    assert.equal(await feed.getByRole("article").count(), 3);
    await page.screenshot({ path: `${artifacts}/${name}-fixes.png` });
    await audit(page, `${name}-fixes`);

    // Search narrows the reports; Reviewed shows reviewed fixes.
    await feed.getByRole("searchbox", { name: "Search fixes" }).fill("docs");
    assert.equal(await feed.getByRole("article").count(), 2);
    await feed.getByRole("searchbox", { name: "Search fixes" }).fill("nothing");
    await feed.getByText("No fixes match this search.").waitFor();
    await feed.getByRole("searchbox", { name: "Search fixes" }).fill("");
    await feed.getByRole("button", { name: "Reviewed" }).click();
    await feed
      .getByRole("heading", { name: "Copy button copies an empty snippet" })
      .waitFor();
    assert.equal(
      await feed.getByRole("button", { name: "Fix this bug" }).count(),
      0,
    );
    await feed.getByRole("button", { name: "Needs review" }).click();

    // Fixing a bug follows the product's states and lands in the review queue.
    const checkout = feed.getByRole("article", {
      name: "Checkout fails for returning customers",
    });
    await checkout.getByRole("button", { name: "Fix this bug" }).click();
    await checkout.getByText("Fix in progress").waitFor();
    await page.clock.runFor(2300);
    await checkout.getByText("Draft fix ready").waitFor();
    await audit(page, `${name}-fix-ready`);
    await checkout.getByRole("button", { name: "Review fix" }).click();
    const reviews = demo.getByRole("region", { name: "Review queue" });
    await reviews
      .getByText("Resolve saved addresses before creating orders")
      .waitFor();
    assert.equal(await reviews.getByRole("listitem").count(), 2);
    assert.equal(
      await nav
        .getByRole("button", { name: "Review queue" })
        .getAttribute("aria-current"),
      "page",
    );
    await audit(page, `${name}-review-queue`);

    // A fix stays ready after moving around the workspace.
    await nav.getByRole("button", { name: "Fixes" }).click();
    await checkout.getByText("Draft fix ready").waitFor();

    // Agents links to sign-up for creating a real agent.
    await nav.getByRole("button", { name: "Agents" }).click();
    const agentsView = demo.getByRole("region", { name: "Agents" });
    assert.equal(await agentsView.getByRole("listitem").count(), 3);
    assert.equal(
      await agentsView
        .getByRole("link", { name: "Create agent" })
        .getAttribute("href"),
      "/sign-up",
    );
    await audit(page, `${name}-agents`);

    // Runs plays a live run: explorer steps, then verifier steps.
    await nav.getByRole("button", { name: "Runs" }).click();
    const runs = demo.getByRole("region", { name: "Runs" });
    await runs.getByText("Testing").waitFor();
    await page.clock.runFor(1300 * 4 + 100);
    await runs.getByText("Verifier").waitFor();
    await page.screenshot({ path: `${artifacts}/${name}-runs.png` });
    await audit(page, `${name}-runs-live`);
    await page.clock.runFor(1300 * 3);
    await runs.getByText("2 bugs verified").waitFor();
    await runs.getByRole("button", { name: "Run again" }).click();
    await runs.getByText("Testing").waitFor();

    // All findings lists every finding with its review state.
    await nav.getByRole("button", { name: "All findings" }).click();
    const all = demo.getByRole("region", { name: "All findings" });
    assert.equal(await all.getByRole("listitem").count(), 4);
    await all.getByText("Reviewed").waitFor();
    await audit(page, `${name}-all-findings`);

    assert.deepEqual(externalRequests, [], `${name}: no external requests`);
    await page.close();
  }

  // Reduced motion shows the finished run and fix right away.
  const reduced = await browser.newPage({ reducedMotion: "reduce" });
  await reduced.goto(url);
  const reducedDemo = reduced.locator("#demo");
  await reducedDemo.getByRole("button", { name: "Runs" }).click();
  await reducedDemo.getByText("2 bugs verified").waitFor();
  await reducedDemo.getByRole("button", { name: "Fixes" }).click();
  await reducedDemo
    .getByRole("button", { name: "Fix this bug" })
    .first()
    .click();
  await reducedDemo.getByText("Draft fix ready").waitFor();

  console.log("Homepage example: passed");
} finally {
  await browser.close();
}
