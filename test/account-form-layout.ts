import assert from "node:assert/strict";
import type { Browser } from "playwright";
import { clerkLook } from "../app/homepage/account-look.ts";

export async function checkAccountForms(browser: Browser, origin: string) {
  const page = await browser.newPage({
    viewport: { width: 320, height: 844 },
    javaScriptEnabled: false,
  });
  try {
    for (const flow of ["sign-in", "sign-up"]) {
      await page.goto(`${origin}/${flow}`);
      const message = page.locator("noscript p");
      assert(
        (await message.innerText()).includes(
          `Turn on JavaScript to ${flow.replace("-", " ")}.`,
        ),
      );
      assert(await message.isVisible());
      assert.equal(
        await message
          .getByRole("link", { name: "Support" })
          .getAttribute("href"),
        "/support",
      );
      assert.equal(await page.locator(".pending:visible").count(), 0);
    }

    // Stand in for Clerk's long provider label and its absolutely positioned
    // feedback inside a fixed-height slot. Use the actual account stylesheet.
    const session = await page.context().newCDPSession(page);
    await session.send("Page.setFontSizes", { fontSizes: { standard: 32 } });
    const layout = await page
      .locator("[data-scene-after]")
      .evaluate((host, look) => {
        host.innerHTML = `
        <style>
          .provider { white-space: nowrap; overflow: hidden; text-overflow: ellipsis }
          .feedback { position: absolute }
        </style>
        <button class="${look.socialButtonsBlockButton}">
          <span class="provider ${look.socialButtonsBlockButtonText}">Continue with GitHub</span>
        </button>
        <div class="cl-formField">
          <div class="${look.formFieldInputGroup}" style="position:relative">
            <input class="${look.formFieldInput}" type="password">
            <button class="${look.formFieldInputShowPasswordButton}" style="position:absolute;right:3px;height:calc(100% - 6px);top:3px"></button>
          </div>
          <div style="height:32px;position:relative">
            <p class="feedback cl-formFieldErrorText ${look.formFieldErrorText}">Use 15 or more characters.</p>
          </div>
        </div>
        <button class="${look.formButtonPrimary}">Continue</button>`;
        const buttons = host.querySelectorAll("button");
        const provider = buttons.item(0);
        const reveal = buttons.item(1);
        const next = buttons.item(2);
        const label = host.querySelector("span")!;
        const error = host.querySelector("p")!;
        const input = host.querySelector("input")!;
        return {
          labelFits:
            label.scrollWidth <= label.clientWidth &&
            label.getBoundingClientRect().height <=
              provider.getBoundingClientRect().height,
          messageFits:
            error.getBoundingClientRect().bottom <
            next.getBoundingClientRect().top,
          revealWidth: reveal.getBoundingClientRect().width,
          reserved: parseFloat(getComputedStyle(input).paddingRight),
          sizes: [input, provider, next].map(
            (element) => getComputedStyle(element).fontSize,
          ),
          width: document.documentElement.scrollWidth,
        };
      }, clerkLook);
    assert(layout.labelFits);
    assert(layout.messageFits);
    assert(layout.revealWidth >= 40 && layout.reserved >= layout.revealWidth);
    assert.deepEqual(layout.sizes, ["32px", "32px", "32px"]);
    assert.equal(layout.width, 320);
  } finally {
    await page.close();
  }
}
