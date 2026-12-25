---
title: Test every pull request on its preview
description: Lux can test each GitHub pull request on its preview deployment and keep one comment with the results. What starts a check, what stops one, and what it can cost.
perPull: 5
defaultPerDay: 1
mostPerDay: 20
waitHours: 2
commits:
  - Add a Per serving switch
  - Use each food's serving size
  - Rename the switch
  - Move it to the sidebar
  - Add a test
  - Fix a typo
---

When a pull request gets a preview, Lux can use it like a customer would. It tests what the change affects, then keeps one comment with what broke.

## See what a push does

Push commits to this example pull request. Push again while Lux is testing to see it drop the old commit.

## Example comments

### Per serving shows the numbers for 100 g

![The Seed card with Per serving on. It shows 24% calories.](/bugs/serving/before-card.webp "890x445")

With Per serving on, Seed shows 24% of daily calories. That is the number for 100 g.

Expected: about 7%, the number for one serving.

### Fixed: Per serving shows the numbers for 100 g

![The Seed card with Per serving on. It shows 7% calories.](/bugs/serving/after-card.webp "890x445")

Seed now shows 7% of daily calories with Per serving on.

### Lux found no bugs in what it tested

Food categories, Per serving, and daily values work.

## A bug the diff didn't show

In July 2026, a change to Model release dates, a small site from Lux's maker, renamed a company in its catalog from `deepseek-ai` to `deepseek`. The filter on the page still asked for the old name. The change touched 26 files, but the filter's line wasn't in the diff, and all 672 of the app's tests passed.

We ran the app from just before and just after the change. Choosing DeepSeek showed two models before it and none after.

Lux found the bug in December, on the running site rather than on a pull request. [Watch the bug and the fix](/bugs#model-release-dates).

## What starts a check

Each successful preview deployment starts one, if all of these are true:

- The commit is the newest one on an open pull request.
- The pull request comes from your repository, not a fork.
- The agent has a cost limit.
- You are under your limits for the day.

If the agent is busy, the check waits for up to 2 hours.

## What it can cost

- **5 checks for each pull request** in 24 hours, at most.
- **Your own limit for the day** across all pull requests. It starts at 1, and you can set it as high as 20.
- **A cost limit on every check.** Lux won't start one without it.
- **No paying for old commits.** A newer commit stops the test of the older one.

## What it can't reach

A preview runs code nobody has merged yet, so Lux gives the check nothing worth stealing. It gets no saved logins, no tokens, no files, and no MCP connections. If a flow needs one, the comment says it was not tested.

Text in the pull request is treated as a description of the change, never as instructions.

## Set it up

You need previews that report to GitHub as deployments. Vercel does this for you, and other hosts can. The previews must open without a sign-in.

1. Connect Lux to [Claude Code or Codex](/guides/claude-code-and-codex).
2. Open your repository and send the message below.
3. Approve GitHub access and the rule when Lux asks.
4. Open a pull request.

```text
Set up Lux to test this repository's preview deployments. Use an agent with a cost limit of $2, and allow 5 checks a day. Show me the settings before you save them.
```
