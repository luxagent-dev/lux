---
title: Find bugs outside the pull request
summary: A change broke a filter that wasn’t in the diff. See how Lux found it, and look for bugs like it.
description: A catalog change broke a filter whose code stayed the same. See how Lux found the bug, and how to have Lux read your code and look for more like it.
---

A change to a catalog broke a filter whose code stayed the same. All 672 tests passed. Lux found the problem by using the filter.

## The filter that stopped working

On Model release dates, the catalog changed one provider’s name from `deepseek-ai` to `deepseek`. The filter still sent the old name. When we tried the same search on either side of the change, we got two models before it and none after it.

The line that set the filter’s value was missing from the diff. A reviewer could have found it by searching the repository for the old name. Lux found it later, when it chose DeepSeek and got an empty table. [Watch the search and the fix](/results#model-release-dates).

## Look for bugs like this

Lux can read your code before it tests. It lists what could go wrong, tries each one in your running app, and reports the ones that fail. The code has to be in a public GitHub repository.

Connect Lux to [Claude Code or Codex](/guides/claude-code-and-codex), then send this.

```text
Use Lux to find bugs in <your app's address>. Save <owner>/<repository> as the project's source repository, so Lux reads the code first. Run it every day at 2:00 AM in my time zone, up to 31 runs a month, with a cost limit of $2 a run. Show me the settings before you save them.
```

Lux credits pay for runs you start yourself. Scheduled runs need your own OpenAI, Anthropic, or Google key.

To catch a bug before you merge, [test each pull request on its preview](/guides/preview-deployments).
