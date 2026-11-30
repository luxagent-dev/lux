# Repository Instructions

## General

- never use docker, use Podman instead.
- Always think from first principles.
- Prefer simplicity over complexity.

## Agent Parity

- Ensure that all new user-facing functionality you add is accessible by agents, unless there is a good reason not to make it agent-accessible.

## Language

- Write user-facing copy in plain, direct language. Prefer short sentences and concrete verbs.

## Software Primitives

Before you add feature code, check for existing logic, data structures, APIs, validation, state handling, and behavior that the change can reuse.

A primitive can be:

- a reusable function
- a data type
- an interface
- an API endpoint
- a validation rule
- a state transition
- a module boundary
- a shared error-handling pattern
- a test helper
- a storage abstraction
- a domain-specific operation

Ask these questions:

1. Does this behavior already exist?
2. Is similar logic duplicated or starting to diverge?
3. Is an implicit concept ready to become an explicit contract?
4. Is weak shared logic making the feature difficult to build?
5. Can a small, reliable abstraction make this task and nearby tasks simpler?
6. Are working boundaries unclear?
7. Are implementation details hiding assumptions that need names?

Improve an existing primitive before you add another feature-specific path when that change makes the current task simpler or more correct.

Do not refactor for its own sake. Refactor only when it supports the current task, removes duplication, clarifies a contract, strengthens correctness, or creates a stable base for nearby work.

## Frontend

- Reuse existing components and styles in `web/`. Check layouts at phone and desktop widths in light and dark color schemes.

## Task isolation

- If two tasks must change the same primitive, complete and merge one before updating the other from `main`.

## After a pull request merges

- Run `git fetch origin main` locally. Verify that `origin/main` contains the merge commit. Keep the current branch and uncommitted files intact.

## Testing

- Never write unit tests after you write code.

- Highly prefer E2E tests as the sole testing mechanism. Use them to verify complex features work. At the end of E2E tests, produce a verifiable and repeatable artifact.

- If you must test a system in isolation, first write down all the ways it could fail, then write the code.

## Lux-specific rules

Never create or edit any .MD files.

Prefer using Kumo https://kumo-ui.com/ for UI components.

Make sure that local development stays as close to production feature parity as possible.

Be obsessed with minimizing runaway costs. There should be no suprisingly large bills or usage for any platform. This means you must be critically aware of any potential infinite loops that generate resources, unnecessary service or resource creation, and resources or services that get forgotten about and stay running forever, even though they aren't being used for anything critical.

The goal is to continuously turn repeated patterns and implicit concepts into simple, reliable, well-tested building blocks.

## Lux frontend

Avoid terminal-style UI. Use sentence-case sans-serif text; reserve monospace for actual code, JSON, commands, and identifiers. Do not use all-caps labels, eyebrow text, or decorative status metadata.

## GitHub billing

- If GitHub billing or a spending limit prevents required CI from starting, confirm the cause and ask the user if you should bypass CI and merge this change into `main`.
- If the user agrees, run available local checks and review the task diff against current `main`. Use an administrator merge without overwriting `main` history. Restore any branch protection that you change, and report that CI did not pass.

## Worktree cleanup

After a task branch merges into `main`, verify the merge and remove its worktree with `git worktree remove` before you finish. Save local changes and stop active processes first.
