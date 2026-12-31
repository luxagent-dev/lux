---
title: Test pull requests beyond code review
summary: Use Lux to spot bugs in parts of the app the pull request didn’t change.
description: Use Lux to check a pull request on its preview and see which steps worked, failed or went untested.
---

A change to a catalog broke a filter whose code stayed the same. All 672 tests passed. Lux found the problem by using the filter.

## The filter that stopped working

On Model release dates, the catalog changed one provider’s name from `deepseek-ai` to `deepseek`. The filter still sent the old name. When we tried the same search on either side of the change, we got two models before it and none after it.

The line that set the filter’s value was missing from the diff. A reviewer could have found it by searching the repository for the old name. Lux found it later, when it chose DeepSeek and got an empty table. [Watch the search and the fix](/blog/bugs-lux-found#model-release-dates).

## What to check on a pull request

During code review, look for places that still use the old name. On the preview, try the task a customer would do. For a catalog change, that might mean filtering by provider and opening a matching model.

[Set up Lux for preview deployments](/guides/preview-deployments). When GitHub reports a successful deployment for an eligible pull request, Lux tests the preview and updates one comment with the results.

## How to read the comment

- **Bug.** Follow the steps in the finding on the same preview. After a fix, check the result on the next deployment.
- **Not tested.** Check these steps yourself. Lux gets no saved logins on a pull request, so it may stop at a sign-in screen.
- **Works.** Lux found no bug in that step. If a customer’s main task is missing, try it before you merge.

If the bug could come back, [turn the steps into a repeatable check](/guides/keep-bugs-fixed).
