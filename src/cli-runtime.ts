import { readFileSync } from "node:fs";
import { type CliId, CLI_BIN } from "./cli-catalog.ts";
export function cliRuntime(ids: CliId[] = []) {
  if (!ids.length) return { files: [], setup_commands: [] };
  return {
    files: [
      {
        type: "inline" as const,
        path: "/workspace/lux-cli/install.cjs",
        data: readFileSync("dist/cli-installer.cjs").toString("base64"),
      },
      {
        type: "inline" as const,
        path: "/workspace/lux-cli/selection.json",
        data: Buffer.from(JSON.stringify(ids)).toString("base64"),
      },
    ],
    setup_commands: [
      {
        cwd: "/workspace",
        command: `env -i PATH=/usr/local/bin:/usr/bin:/bin HTTP_PROXY="$HTTP_PROXY" HTTPS_PROXY="$HTTPS_PROXY" NO_PROXY="$NO_PROXY" NODE_EXTRA_CA_CERTS="$NODE_EXTRA_CA_CERTS" NODE_USE_ENV_PROXY=1 "$(command -v node)" /workspace/lux-cli/install.cjs`,
      },
    ],
  };
}
export function cliInstructions(ids: CliId[] = []) {
  return ids.length
    ? `Selected CLIs are installed at ${CLI_BIN}: ${ids.join(", ")}. Check /workspace/outputs/cli-setup.json before testing. Installation failure is a blocker. Use the installed absolute paths; do not upgrade or install replacements. Use command://program/ as the finding surface for a selected CLI.`
    : "";
}
