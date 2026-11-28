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
  if (!ids.length) return "";
  return [
    `Selected CLIs are installed at ${CLI_BIN}: ${ids.join(", ")}. Read /workspace/outputs/cli-setup.json and copy it to /workspace/outputs/cli-installed.json for run evidence. Installation failure is a blocker. Use the installed versions and command://program/ finding surfaces.`,
    ids.some((id) => id.startsWith("gh@"))
      ? "For gh API requests, assign the selected GitHub token placeholder to GH_TOKEN for the command. Use the token variables listed in this task. Do not run gh auth login or persist credentials in config."
      : "",
    ids.some((id) => id.startsWith("stripe@"))
      ? 'For Stripe API requests, use --api-key sk_test_lux_placeholder --request-header "Authorization: Bearer $TOKEN_VARIABLE" with the selected Stripe token variable. The dummy key satisfies local format validation; the header uses the provider placeholder. Stripe login and listen are unsupported.'
      : "",
  ]
    .filter(Boolean)
    .join("\n");
}
