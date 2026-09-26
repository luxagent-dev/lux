Never create or edit any .MD files.

Prefer using Kumo https://kumo-ui.com/ for UI components.

Use podman instead of Docker.

Make sure that local development stays as close to production feature parity as possible.

Be obsessed with minimizing runaway costs. There should be no suprisingly large bills or usage for any platform. This means you must be critically aware of any potential infinite loops that generate resources, unnecessary service or resource creation, and resources or services that get forgotten about and stay running forever, even though they aren't being used for anything critical.

Before implementing a change, review the relevant existing code and identify whether the new work overlaps with logic, data structures, APIs, validation, state handling, or behavior that already exists.

Use the existing code as context to decide whether the system needs better primitives.

A primitive may be:                       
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

Before adding new feature code, ask:      
1. Does this behavior already exist somewhere?
2. Is similar logic duplicated or beginning to diverge?
3. Is there an implicit concept in the code that should be made explicit?
4. Is a feature becoming hard to build because the underlying primitives are weak?
5. Would a small, reliable abstraction make this feature and future features simpler?
6. Are there places where the code is working but the boundaries are unclear?       
7. Are there assumptions hidden in implementation details that should become named contracts?

When you find these opportunities, prefer improving the underlying primitive before layering more behavior on top.

Do not refactor for its own sake. Refactor only when it makes the current task simpler, removes duplication, clarifies a concept, strengthens correctness, or creates a stable foundation for nearby future work. 

The goal is to continuously turn repeated patterns and implicit concepts into simple, reliable, well-tested building blocks.

## FRONTEND

Avoid terminal-style UI. Use sentence-case sans-serif text; reserve monospace for actual code, JSON, commands, and identifiers. Do not use all-caps labels, eyebrow text, or decorative status metadata.

## GitHub billing

- If GitHub billing or a spending limit prevents required CI from starting, confirm the cause and ask the user if you should bypass CI and merge this change into `main`.
- If the user agrees, run available local checks and review the task diff against current `main`. Use an administrator merge without overwriting `main` history. Restore any branch protection that you change, and report that CI did not pass.

## After a pull request merges

- Run `git fetch origin main` locally. Verify that `origin/main` contains the merge commit. Keep the current branch and uncommitted files intact.
