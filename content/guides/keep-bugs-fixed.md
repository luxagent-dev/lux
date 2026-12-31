---
title: Keep a fixed bug from coming back
summary: Turn the steps in a finding into a Playwright test, or ask Lux to check the fix.
description: See how Lux found a broken filter, and how to turn the steps in a finding into a Playwright test or a check that Lux repeats.
---

Every finding has the steps that show the bug. Put them in a test, and you will know if the bug returns.

## What Lux found

On Model release dates, Lux chose DeepSeek in the provider filter. The catalog had seven models from DeepSeek, but the table came back empty.

![The search returned 200 OK and zero rows.](/bugs/deepseek/before-3.webp)

The filter asked for `deepseek-ai`. The catalog used `deepseek`. [Watch the search before and after the fix](/blog/bugs-lux-found#model-release-dates).

## Write the test

If your project already uses Playwright, start with the steps in the Lux finding. For this filter, the check selects DeepSeek, runs the search and counts the rows whose names start with `deepseek/`.

```ts
import { expect, test } from "@playwright/test";

test("the DeepSeek filter finds models", async ({ page }) => {
  await page.goto("/");
  const provider = page.getByLabel("Provider");
  await provider.selectOption({ label: "DeepSeek" });
  await page.getByRole("button", { name: "Search" }).click();
  const rows = page.getByRole("row", {
    name: /^deepseek\//,
  });
  await expect(rows).toHaveCount(7);
});
```

The test found zero rows before the fix and seven after it. If the catalog changes often, use a fixed set of models for the test so a new release won’t break it.

## Or ask Lux to check the fix

For a bug Lux found in a running app, it tries the steps again. For a bug it found by reading code, it reads the current code again without running it.

Connect [your coding agent](/guides/claude-code-and-codex) to Lux, then send this.

```text
Save the last bug Lux found as a regression check, and run it now.
```

You can run the check again after any change. Each run uses an AI model, which costs money. Lux can't save a bug it found on a pull request's preview this way.
