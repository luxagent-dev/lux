# Security policy

Lux stores provider keys and target credentials, and it runs agents against real applications. Please report vulnerabilities privately.

## Reporting a vulnerability

Use GitHub's private vulnerability reporting: open the repository's **Security** tab and choose **Report a vulnerability**. Do not open a public issue for a security problem.

Please include:

- the affected component (web app, worker, CLI, MCP server, chat bot, or deployment configuration)
- steps to reproduce, or a proof of concept
- the impact you observed

You should get an acknowledgement within a few days. Please give us reasonable time to release a fix before you disclose the issue publicly.

## Scope

Areas of particular interest:

- account isolation: reading or changing another account's projects, runs, findings, or evidence
- escaping an agent's scope, or reaching private or metadata network addresses from hosted runs
- exposure of saved keys, vault values, cookies, or generated passwords
- worker credentials that grant more than run-scoped access
- draft-fix runs reaching saved secrets: they run repository scripts and must receive none
- repository runs reaching saved secrets: they read text that anyone may have written and must receive none
- a repository's own tests reaching the network, the agent's files or a secret from inside the sandbox

Only test against your own deployment or local instance. Do not test the hosted service in ways that affect other users.
