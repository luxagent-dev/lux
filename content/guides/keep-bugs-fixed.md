---
title: Lux and Playwright
summary: Turn a bug Lux found into a test that catches it if it comes back.
description: See how Lux found a broken filter and how a Playwright test can catch the same bug if it returns.
---

Give Lux a goal, such as finding a model by provider. Lux chooses steps in your app and reports what went wrong. With Playwright, you write the steps and the result you expect, then run that check again whenever the app changes.

## What Lux found

On Model release dates, Lux chose DeepSeek in the provider filter. The catalog had seven models from DeepSeek, but the table came back empty.

![The search returned 200 OK and zero rows.](/bugs/deepseek/before-3.webp)

The filter asked for `deepseek-ai`. The catalog used `deepseek`. [Watch the search before and after the fix](/blog/bugs-lux-found#model-release-dates).

## How to check the fix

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
