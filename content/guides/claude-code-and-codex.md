---
title: Use Lux in Claude Code and Codex
description: Connect Lux with one command, then ask your agent to test your app, read what broke, and fix it. Includes a real session.
---

Connect Lux once. Then ask for a test in the same place you write the code, and have the bugs fixed there too.

## Connect

You need a Lux account. [Create one](/sign-up) first.

### Claude Code

Run this in your terminal:

```bash
claude mcp add --transport http lux https://luxagent.dev/mcp
```

Then open Claude Code, type `/mcp`, choose Lux, and sign in.

### Codex

Run this in your terminal:

```bash
codex mcp add lux --url https://luxagent.dev/mcp
```

Sign in when your browser opens.

## A real session

These are real calls to Lux from Claude Code on 24 December 2026, about a bug in the puzzle site Dailyo. We shortened the answers.

### You

What did Lux find about St. Petersburg in Dailyo?

### lux_post_findings_search

```json
{ "search": "St. Petersburg", "includeClosed": true, "pageSize": 5 }
```

One finding, medium severity: Cities asks “Find St. Petersburg” without a country and scores a correct pin in Russia as 8,407 km off.

### lux_get_findings_by_id_report

```json
{ "id": "d8e9676c-351f-4e26-b03b-83eb5e58cd35" }
```

Five steps to repeat it, what Lux expected, what it saw, and this suggested fix: when a city's name appears more than once in the data, show the country too.

![A pin on St. Petersburg, Russia, marked 8,407 km away.](/bugs/cities/before-4.webp)

### The result

Claude Code wrote the fix, and it was merged in [pull request 248](https://github.com/gholtzap/Dailyo/pull/248). Eight city names had the same problem. [Watch the bug and the fix](/bugs#dailyo).

## What to ask for

**Test a change you just made**

```text
Use Lux to test the sign-up flow on https://staging.example.com. Set a cost limit of $2 and show me the settings before you start.
```

**Fix what it finds**

```text
Read the newest Lux findings for this project. Repeat each bug yourself, fix the ones that are real, and tell me which ones you don't agree with.
```

**Check a fix**

```text
Ask Lux to check that the last bug is fixed on the live site.
```

## Before you start a test

- **Tests use an AI model, which costs money.** In Lux, save your own OpenAI, Anthropic, or Google key and that provider bills you, or [buy Lux credits](/pricing). Don't paste a key into the chat.
- **Test only apps you own** or have written permission to test.
- **Use a test account.** Lux signs in, submits forms, and changes data.
- **Give it an address it can reach.** For `localhost`, use [the `lux` command](https://github.com/luxagent-dev/lux#quick-start-standalone-cli) on that computer.
- **Set a cost limit.** Lux stops the run when it gets there.

Some actions need your approval. Your agent gives you a link, you approve it, and it carries on.
