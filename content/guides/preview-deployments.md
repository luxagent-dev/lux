---
title: Test every pull request on its preview
summary: Set up Lux to test each preview and post the results on GitHub.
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

## How to read the comment

- **Bug.** Follow the steps in the finding on the same preview. After a fix, check the result on the next deployment.
- **Not tested.** Check these steps yourself. Lux gets no saved logins on a pull request, so it may stop at a sign-in screen.
- **Works.** Lux found no bug in that step. If a customer’s main task is missing, try it before you merge.

If the bug could come back, [turn the steps into a repeatable check](/guides/keep-bugs-fixed).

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

Save your own key under **AI provider keys** in **Workspace settings**. Your host must report previews to GitHub as deployments. Vercel does this for you, and other hosts can.

1. Connect [your coding agent](/guides/claude-code-and-codex) to Lux.
2. Open your repository and send the message below.
3. Approve GitHub access and the rule when Lux asks.
4. Open a pull request.

```text
Set up Lux to test this repository's preview deployments. Use an agent with a cost limit of $2, and allow 5 checks a day. Show me the settings before you save them.
```

[See how Lux found a broken filter missing from the diff](/guides/beyond-code-review).
