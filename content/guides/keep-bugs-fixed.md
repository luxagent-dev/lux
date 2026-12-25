---
title: Keep a bug fixed with a Playwright test
description: Turn a bug that Lux found into a Playwright test that fails if the bug comes back. The prompt to send, and a real bug with its test.
---

If your app already has Playwright tests, your coding agent can turn a bug that Lux found into one more. If the bug comes back, that test fails.

## Ask for the test

1. Connect Lux to [Claude Code or Codex](/guides/claude-code-and-codex).
2. Test your app with Lux.
3. When Lux finds a bug, open your app's repository and send this message.

```text
Read the newest Lux finding for this project and repeat the bug yourself. If it is real, write a Playwright test that fails because of it. Then fix the bug and show me the test passing.
```

## A real bug and its test

Model release dates is a small site from Lux's maker that lists AI models. Lux chose DeepSeek in the provider filter and got an empty table, although the catalog had seven DeepSeek models. The page asked for `deepseek-ai`, but the catalog calls the company `deepseek`.

![An empty table that says 200 OK, 0 rows.](/bugs/deepseek/before-3.webp)

[Watch the bug and the fix](/bugs#model-release-dates).

We wrote this test for the bug:

```ts
import { expect, test } from "@playwright/test";

test("the DeepSeek filter finds models", async ({ page }) => {
  await page.goto("/");
  await page.getByLabel("Provider").selectOption({ label: "DeepSeek" });
  await page.getByRole("button", { name: "Search" }).click();
  await expect(page.getByRole("row", { name: /^deepseek\// })).toHaveCount(7);
});
```

It failed with 0 rows on the version Lux tested, and passed with 7 on the fixed one.
