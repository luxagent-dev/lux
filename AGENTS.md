# Repository Instructions

Before you finish, run `bun run check`, `bun run lint`, and the tests that cover your change.

When GitHub fails or a billing error stops CI, use the Mac mini (`gavinmini-1`) as the backup:

- If GitHub billing stops CI, merge with `node scripts/mini-backup.mjs merge <PR>` on the Mac mini. Gavin has approved this bypass in advance; do not ask. The script refuses unless billing is the only failure and the Mac mini check passes.
- For other CI outages, run `node scripts/mini-backup.mjs check <PR>` on the Mac mini.
- While GitHub is down, push to `gavinmini@gavinmini-1:git/gholtzap/lux.git`. When it is back, run `node scripts/mini-backup.mjs sync` on the Mac mini.
