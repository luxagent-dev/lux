---
title: Find bugs in a GitHub repository
summary: Choose a public repository, set your limits, and review the bugs Lux finds in its code.
description: How to start or schedule an investigation of a public GitHub repository, read a finding with its root cause and code, and get the bug fixed.
---

Lux reads the code and reports the bugs it finds. Nothing has to be running, and you don't need a pull request.

## Before you start

- **Create an account.** [Sign up](/sign-up) if you don't have one.
- **Check that the repository is public.** Lux can't read private repositories yet.
- **Choose how to pay.** Each run uses an AI model, which costs money. To use Lux credits, buy some, then choose a Claude model as the default model in Workspace settings. Or save your own OpenAI, Anthropic, or Google key.

## Choose a repository

A new workspace starts here. In one that already has agents, open **Agents** and choose **New investigation**.

Choose **Connect GitHub** to pick from a list, or enter the repository's address and choose **Continue**. In a company workspace, only an admin can connect GitHub.

## Set up the investigation

![The New investigation window, with the repository, branch, cost limit, time limit, and when to start.](/guides/new-investigation.webp "768x484")

- **Branch.** Lux reads the newest commit when a run starts.
- **Cost and time limits.** Lux stops the run when it reaches either one.
- **When.** Start now, or choose hourly, daily or weekly. Lux credits pay for runs you start yourself. Scheduled runs need your own AI key.

Lux decides where to look. It starts with the parts where a bug would do the most harm, and the next run on that branch starts with the parts it didn't reach.

If something is missing, such as a key, Lux asks for it before the run starts.

## Read a finding

This one is from the [demo](/demo), which uses a made-up shop.

![A finding titled Editing an order applies its discount twice, with what was expected, what happened, the root cause, and five lines of code.](/guides/finding.webp "701x450")

- **Root cause** says why the code does the wrong thing.
- **Code** shows the lines. The link above them opens the same commit on GitHub.
- **Steps to reproduce** give the input or the order of events that shows the bug.
- **Suggested fix** describes a small change that fixes the cause.

Lux checks that the lines are in the repository, but it doesn't run the code. Follow the steps yourself before you change anything.

If the code is meant to work that way, close the finding as invalid and give the reason. Later runs won't report it again.

## Fix the bug

Fix it yourself, or [ask Claude Code or Codex](/guides/claude-code-and-codex) to read the finding and fix it.

If the repository holds a web app, Lux can open a draft pull request. Turn on **Automatic fixes** in the project's settings. Lux tests the fix in a browser, and you decide when to merge.

## Check bugs in the running app

If the app is running somewhere, Lux can try what it suspects there too. Open the repository's agent, choose **Running app**, and add the address. Then select the app when you start a new investigation.

Only add apps you own or have written permission to test.
