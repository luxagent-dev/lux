## ELI5

<!-- Explain in one or two plain sentences what gets better and for whom. Skip technical terms. -->

## Problem

<!-- Who runs into this? What do they do, and what goes wrong? Link the issue. Use Fixes #123 if this closes it. -->

## What Changed

<!-- Describe what users saw before, what they see now and how the change works. -->
<!-- Start a separate line with **Behavior change:** for each changed API response, default or stored value. -->
<!-- Name the roadmap, docs, examples or generated files you checked. Link updates and give results, or explain why the existing docs still apply. -->

## Why

<!-- What alternatives did you consider? Why is this approach worth the tradeoff? -->

## Visual Proof

<!-- For UI or behavior changes, show the same steps and data before and after. Let reviewers switch between matching captures using labeled links or separate Before and After details blocks. Prefer video for motion. Otherwise write “N/A” and explain why. -->
<!-- Use only seeded or mock data. Upload with gh image if installed, or drag and drop into GitHub. Never commit review media. -->
<!-- For design changes, answer https://github.com/luxagent-dev/lux/blob/dev/DESIGN.md#checklist and show 390px and 1440px screenshots beside the homepage or console. -->

## Testing

<!-- Give the setup, steps, expected result and observation so a reviewer can repeat the test. List platforms actually tested and any gaps. For user-facing features, cover phone and desktop in a personal workspace and as a non-admin company member. -->
<!-- Name each test file and the costly regression it catches. If no tests changed, explain why. Exercise real behavior. Avoid source-text assertions, fixed sleeps and mocks that supply the answer. -->

- [ ] I manually tested the change locally.
- [ ] I saw the added tests fail without the change and pass with it.

## Performance

<!-- How often does this run? Consider hot paths, disk I/O, subprocesses and memory as data or concurrency grows. Give before and after measurements with units and conditions, explain the tradeoff and fix regressions before merging. If there is no impact, write “None because …”. -->

## Risk

<!-- Choose Low, Medium or High and explain why. Who is affected? Which permissions, workspace or data boundaries matter? What could fail, how would we notice and how would we roll back? -->

## AI Disclosure

<!-- External contributors only. Describe any AI assistance and how you verified the work, or write “None”. Internal contributors leave this blank. -->

## Review

<!-- Where should reviewers start? Point out the hardest decision, edge cases and anything you still need checked. -->

## Agent skill upstream boundary

<!-- For agent skill changes, identify the upstream source, revision and license. Distinguish upstream material from Lux-specific changes. Leave unchecked if inapplicable. -->

- [ ] I verified the provenance and reuse rights of the skill and kept upstream and Lux-specific changes separate.

## Notes

<!-- Flag relevant security, Linux, Windows, macOS, SSH, mobile, backwards compatibility or performance concerns. Report vulnerabilities privately via https://github.com/luxagent-dev/lux/security/advisories/new. -->

## Checklist

<!-- Check only what you verified. Leave pending and inapplicable items unchecked. Explain gaps above. -->

- [ ] This PR addresses one problem.
- [ ] I explained the change and why it helps.
- [ ] I [checked the docs](https://github.com/luxagent-dev/lux/blob/dev/CONTRIBUTING.md#keeping-docs-current) and gave evidence or a reason for leaving them unchanged.
- [ ] I described the risk and rollback.
- [ ] I attached switchable before and after proof for UI or behavior changes.
- [ ] All captures use seeded or mock data.
- [ ] I reviewed the full diff.
- [ ] I listed tested platforms and coverage gaps.
- [ ] `bun run check`, `bun run lint`, `bun run format:check` and relevant tests passed.
- [ ] As an outside contributor, I followed [the contribution guide](https://github.com/luxagent-dev/lux/blob/dev/CONTRIBUTING.md) and completed AI Disclosure.
