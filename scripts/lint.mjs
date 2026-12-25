import { runBun } from "./bun-command.mjs";

runBun("lint", [
  "--type-aware",
  "--deny-warnings",
  ...(process.argv.length > 2
    ? process.argv.slice(2)
    : ["src", "web", "app", "scripts", "test"]),
]);
