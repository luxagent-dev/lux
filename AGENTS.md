# Repository Instructions

Before you finish, run `bun run check`, `bun run lint`, and the tests that cover your change.

When GitHub fails or a billing error stops CI, use the Mac mini (`gavinmini-1`) as the backup:

- Run `node scripts/mini-backup.mjs check <PR>` on the Mac mini for CI.
- While GitHub is down, push to `gavinmini@gavinmini-1:git/gholtzap/lux.git`. When it is back, run `node scripts/mini-backup.mjs sync` on the Mac mini.
- Ask the user before an administrator merge that bypasses GitHub CI.
