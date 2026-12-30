# Repository Instructions

Before you finish, run `bun run check`, `bun run lint`, and the tests that cover your change.

When GitHub fails or a billing error stops CI, use the Mac mini (`gavinmini-1`) as the backup:

- If GitHub billing stops CI, merge with `node scripts/mini-backup.mjs merge <PR>` on the Mac mini. Gavin has approved this bypass in advance; do not ask. The script refuses unless billing is the only failure and the Mac mini check passes.
- For other CI outages, run `node scripts/mini-backup.mjs check <PR>` on the Mac mini.
- While GitHub is down, push to `gavinmini@gavinmini-1:git/gholtzap/lux.git`. When it is back, run `node scripts/mini-backup.mjs sync` on the Mac mini.

## CI on GitHub or the Mac mini

- The full CI system for this repository must run on GitHub and on Gavin's Mac mini. There must be no gaps: every workflow, job, check, and platform target must run on either host with the same result.
- Do not add a CI job, step, check, secret, or dependency that only one host can run. When you change CI, prove it runs on both hosts, or report which host you could not test.

## Interface and page design

- Before you change a page, a component, a style, or text people see, read [DESIGN.md](DESIGN.md) in full and follow it. This applies to every agent and every person, for public pages and the dashboard.
- Use only the values and components it lists. You must not invent a color, size, corner, shadow, or component.
- If nothing fits, use the closest component and say so in the pull request.
- Go through the checklist at the end of DESIGN.md. In the pull request, show screenshots at 390 and 1440px wide next to the homepage or console.

## Personal and company workspaces

- Every feature must work equally well in a personal workspace and a company workspace. Neither one is the main product.
- For each API operation you add or change, record in `src/workspace-access.ts` which company roles may use it, whether it acts for the person or the open workspace, and which workspace policy applies. `bun run lint` fails when that record is missing or the server enforces something else. Choose the narrowest roles that fit the operation; don't copy the server's current answer just to pass the check.
- Test user-facing features end to end in a personal workspace and in a company workspace as a member who is not an admin, on phone and desktop widths.
- Keep company concepts such as roles, members, and policies out of personal workspace screens. Never let a personal shortcut skip a company role or policy check.

## Pull requests

- Read the `pr-description` skill before running `gh pr create` or `gh pr edit` if available. For every new PR, including drafts, use [the Lux template](.github/pull_request_template.md). Write only its two sections, ELI5 and Evidence, even if the skill suggests another format. Reviewers can read the code, so don't describe it. Follow [the CLI instructions](CONTRIBUTING.md#pull-requests) and claim only what you verified.
- Follow [Keeping docs current](CONTRIBUTING.md#keeping-docs-current) before opening a PR and when its scope changes. Use [ROADMAP.md](ROADMAP.md) for approved goals. Include affected docs, examples and regenerated files in the same PR. After merge, update linked issues or hand that step to the maintainer.
- Leave existing PRs in their original format. Never require the new template for edits, pushes or reviews on those PRs.
- Write titles in sentence case, in 12 words or fewer. Name the behavior, not code: no identifiers, HTTP methods, status codes, or routes.
- Give measured results with units and conditions. Leave routine check logs in CI.

## Where data is stored

- Runs are rows in the Postgres table `lux_records` with `kind = 'run'`. Their details are in the `data` JSONB column. Projects, agents, findings, and evidence metadata share that table.
- The hosted app uses Postgres on Neon. Local development uses the `lux_local` database in Podman.
- Evidence bodies are in private S3 storage. Postgres keeps their metadata and SHA-256 hashes.
