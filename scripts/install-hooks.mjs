import { execFileSync } from "node:child_process";
if (!process.env.CI && !process.env.VERCEL) {
  const git = (...args) =>
    execFileSync("git", args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  let repository = false;
  try {
    repository = git("rev-parse", "--is-inside-work-tree") === "true";
  } catch {
    /* Published sources have no Git metadata. */
  }
  if (repository) {
    let existing = "";
    try {
      existing = git("config", "--get", "core.hooksPath");
    } catch {
      /* Git has no custom hook directory by default. */
    }
    if (existing && existing !== ".githooks")
      throw new Error(
        `Keep the existing hook directory (${existing}); chain .githooks/pre-push from its pre-push hook.`,
      );
    git("config", "--local", "core.hooksPath", ".githooks");
  }
}
