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

    // Use Clerk's long labels and its fixed-height feedback slot with the
    // actual account stylesheet.
    const session = await page.context().newCDPSession(page);
    await session.send("Page.setFontSizes", { fontSizes: { standard: 32 } });
    // Long words in Clerk's sign-in, recovery and sign-up headings.
    const titles = [
      "Set new password",
      "Verification code",
      "Forgot password?",
      "Password compromised",
      "Check your WhatsApp",
      "Verification link",
      "Reset password",
      "Reset password code",
      "Enter your password",
      "Two-step verification",
      "Sign in to Lux with WhatsApp",
      "Continue to Lux",
      "Access restricted",
      "Sign up to Lux with WhatsApp",
      "Successfully verified email",
      "Verify your WhatsApp",
      "Successfully signed in",
      "This verification link is invalid",
      "This verification link has expired",
      "Verification link is invalid for this device",
      "Successfully signed up",
      "Password untrusted",
      "Verifying your request",
    ];
    const layout = await page.locator("[data-scene-after]").evaluate(
      async (host, { look, titles }) => {
        host.innerHTML = `
        <style>
          .method { white-space: nowrap; overflow: hidden; text-overflow: ellipsis }
          .feedback { position: absolute }
        </style>
        <div class="cl-header">
          <h1 class="cl-headerTitle ${look.headerTitle}"></h1>
        </div>
        <button class="${look.socialButtonsBlockButton}">
          <span class="method ${look.socialButtonsBlockButtonText}">Continue with GitHub</span>
        </button>
        <button class="${look.alternativeMethodsBlockButton}">
          <span class="method ${look.alternativeMethodsBlockButtonText}">Email code to someone.with.long.name@shop.test</span>
        </button>
        <div class="cl-formField">
          <div class="${look.formFieldInputGroup}" style="position:relative">
            <input class="${look.formFieldInput}" type="password">
            <button aria-label="Show password" class="${look.formFieldInputShowPasswordButton}" style="position:absolute;right:3px;height:calc(100% - 6px);top:3px"></button>
          </div>
          <div style="height:32px;position:relative">
            <p class="feedback cl-formFieldErrorText ${look.formFieldErrorText}">Use 15 or more characters.</p>
          </div>
        </div>
        <button type="submit" class="${look.formButtonPrimary}">Continue</button>`;
        const heading = host.querySelector("h1")!;
        await document.fonts.load(
          getComputedStyle(heading).font,
          titles.join(" "),
        );
        const split = titles.filter((title) => {
          heading.textContent = title;
          if (heading.scrollWidth > heading.clientWidth) return true;
          const word = document.createRange();
          return Array.from(title.matchAll(/\S+/g)).some((match) => {
            word.setStart(heading.firstChild!, match.index);
            word.setEnd(heading.firstChild!, match.index + match[0].length);
            return word.getClientRects().length > 1;
          });
        });
        const labels = host.querySelectorAll(".method");
        const reveal = host.querySelector(
          'button[aria-label="Show password"]',
        )!;
        const next = host.querySelector('button[type="submit"]')!;
        const error = host.querySelector("p")!;
        const input = host.querySelector("input")!;
        return {
          split,
          labelsFit: Array.from(labels).every((label) => {
            const button = label.closest("button")!.getBoundingClientRect();
            const text = label.getBoundingClientRect();
            return (
              label.scrollWidth <= label.clientWidth &&
              text.top >= button.top &&
              text.bottom <= button.bottom
            );
          }),
          messageFits:
            error.getBoundingClientRect().bottom <
            next.getBoundingClientRect().top,
          revealWidth: reveal.getBoundingClientRect().width,
          reserved: parseFloat(getComputedStyle(input).paddingRight),
          sizes: [input, ...labels, next].map(
            (element) => getComputedStyle(element).fontSize,
          ),
          width: document.documentElement.scrollWidth,
        };
      },
      { look: clerkLook, titles },
    );
    assert.deepEqual(layout.split, []);
    assert(layout.labelsFit);
    assert(layout.messageFits);
    assert(layout.revealWidth >= 40 && layout.reserved >= layout.revealWidth);
    assert.deepEqual(layout.sizes, ["32px", "32px", "32px", "32px"]);
    assert.equal(layout.width, 320);
  } finally {
    await page.close();
  }
}
