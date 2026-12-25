---
title: Test pull requests beyond code review
description: A code review reads the change. A test uses the app that the change makes. What each one catches and misses, with a real bug that the change itself didn't show.
---

**A code review reads the change. A test uses the app that the change makes.** Reviews find mistakes you can see in the code. Tests find what goes wrong when someone uses it. Neither replaces the other, so do both on changes that matter.

We make Lux, which does the second kind, so read this with that in mind.

## What each one catches

### Reading the change

- **Good at:** wrong logic, unsafe code, missing tests, and code that will be hard to change later. It can also cover code that people rarely reach.
- **Can miss:** a break in a file that the change doesn't touch, a button that something covers, or a setting that is wrong only where the app runs.

### Using the app

- **Good at:** broken steps, wrong numbers, and screens that stop people. It doesn't matter which file caused them.
- **Can miss:** anything the test didn't reach, unsafe code with no visible effect, and problems that need rare timing. It says nothing about how clear the code is.

## A bug the change didn't show

Model release dates is a small site that lists AI models. It belongs to Lux's maker. In July 2026, a change added more models to its catalog and renamed one company from `deepseek-ai` to `deepseek`. The filter on the page still asked for the old name.

We ran the app from just before and just after that change:

- **The filter broke.** Choosing DeepSeek showed two models before the change and none after it.
- **The change didn't show it.** It touched 26 files, but the filter's line was not in it, even as a nearby line.
- **The app's tests didn't notice.** All 672 passed.

Lux found the bug in December by choosing DeepSeek and getting an empty table. [Watch the bug and the fix](/bugs#model-release-dates).

This is an example of the gap, not proof that Lux would have caught it in time. The change was not a pull request, and Lux was not checking it that day. We didn't try a review tool on it either. A reviewer who searched the whole repository for the old name could have found it.

## Tools for each kind

- **[GitHub Copilot code review](https://docs.github.com/en/copilot/concepts/agents/code-review)** reviews code and suggests fixes you can apply.
- **[Greptile](https://www.greptile.com/docs/introduction)** reviews pull requests with a map of the whole repository, so it looks beyond the changed lines.
- **[CodeRabbit](https://docs.coderabbit.ai/overview/pull-request-review)** reviews pull requests. Its [Verify](https://docs.coderabbit.ai/verify) product also tests the app: it starts your app in its own sandbox and uses it, mostly through a browser.
- **Lux** tests the app on the preview deployment you already have, and keeps one comment on the pull request with what it tested and what it found.

If you don't have preview deployments, or your code is on GitLab, Bitbucket, or Azure DevOps, CodeRabbit Verify may suit you better.

Keep your own automated tests too. They are the cheapest way to check what you already know about.

## Set up checks with Lux

You need three things:

- a GitHub repository whose previews are reported to GitHub as deployments, which Vercel does for you
- [Lux connected to Claude Code or Codex](/guides/claude-code-and-codex)
- a Lux agent with a cost limit

The [preview deployments guide](/guides/preview-deployments) has the message to send, shows what each push does, and lists what a check can cost.

## What Lux can't do on a pull request

- **It needs a preview it can open.** If the preview itself asks for a sign-in, Lux can't get in.
- **It skips forks.** Only pull requests from your own repository are tested.
- **It has no saved logins.** A preview runs code that nobody has merged yet, so Lux gets no saved logins or tokens. A flow that needs one is listed as not tested.
- **It doesn't approve or merge.** It leaves a comment, and you decide.
- **Draft fixes do not support private repositories yet.** They work only for public repositories on GitHub.
- **It can miss bugs.** A comment with no bugs means Lux found none in what it tested.

## A sensible order

1. Run your automated tests. They are fast and give the same answer each time.
2. Review the code.
3. Test the steps that the change can affect, on the preview.
4. Read both sets of comments, then decide.

## Where these facts come from

Facts about other products come from their own documentation, linked above and read on December 25, 2026. The Lux facts come from its code. If something here is wrong or out of date, [tell us](/support).
