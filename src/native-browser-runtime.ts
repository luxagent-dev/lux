import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type {
  AgentToolParam,
  EnvironmentParam,
} from "openai/resources/beta/agents/agents";
import { ensure } from "./domain.ts";

export type NativeBrowserAccess = {
  origin: string;
  runId: string;
  token: string;
  credentialEnv?: string;
};
export const NATIVE_PLAYWRIGHT_VERSION = "1.63.0";
export const nativeBrowserLauncher = [
  "#!/bin/sh",
  "set -eu",
  'if [ "$(id -u)" = 0 ]; then exec runuser -u lux-browser -- node /workspace/lux-browser/server.cjs "$@"; fi',
  'exec node /workspace/lux-browser/server.cjs "$@"',
].join("\n");
export const nativeBrowserSetup = [
  "set -eu",
  "mkdir -p /workspace/lux-browser/node_modules",
  'ln -sfn "$(npm root -g)/playwright" /workspace/lux-browser/node_modules/playwright',
  "playwright install --only-shell chromium",
  'if [ "$(id -u)" = 0 ]; then',
  "  id lux-browser >/dev/null 2>&1 || useradd --system --user-group --no-create-home --home-dir /tmp/lux-browser-home lux-browser",
  "  install -d -m 0755 -o lux-browser -g lux-browser /workspace/outputs/browser /tmp/lux-browser-home",
  "  chmod o+x /workspace",
  "  chmod -R a+rX /workspace/lux-browser",
  "fi",
  "sh /workspace/lux-browser/start.sh --check",
].join("\n");

export function nativeBrowserRuntime(access: NativeBrowserAccess) {
  const source = readFileSync(resolve("dist/native-browser.cjs"));
  ensure(
    source.length <= 2500000,
    "Browser runtime exceeds the inline package limit.",
    503,
  );
  const tool: AgentToolParam = {
    type: "mcp",
    server_label: "lux_browser",
    required: true,
    allowed_tools: ["browser", "register_cleanup", "verify_cleanup"],
    transport: {
      type: "stdio",
      command: "/bin/sh",
      args: ["/workspace/lux-browser/start.sh"],
      cwd: "/workspace/lux-browser",
      env_vars: [
        "LUX_BROWSER_ORIGIN",
        "LUX_BROWSER_RUN_ID",
        "LUX_BROWSER_TOKEN",
        "LUX_TEST_USERNAME",
        "LUX_TEST_PASSWORD",
        "PLAYWRIGHT_BROWSERS_PATH",
        ...(access.credentialEnv ? [access.credentialEnv] : []),
      ],
    },
  };
  const environment: Extract<EnvironmentParam, { type: "openai_hosted" }> = {
    type: "openai_hosted",
    container_size: "small",
    desktop: { enabled: false },
    network: { access: "enabled" },
    packages: {
      npm: ["playwright@" + NATIVE_PLAYWRIGHT_VERSION],
      system: ["passwd", "util-linux"],
    },
    files: [
      {
        type: "inline",
        path: "/workspace/lux-browser/server.cjs",
        data: source.toString("base64"),
      },
      {
        type: "inline",
        path: "/workspace/lux-browser/start.sh",
        data: Buffer.from(nativeBrowserLauncher).toString("base64"),
      },
    ],
    setup_commands: [
      { command: nativeBrowserSetup, cwd: "/workspace/lux-browser" },
    ],
    env: {
      LUX_BROWSER_ORIGIN: access.origin,
      LUX_BROWSER_RUN_ID: access.runId,
      LUX_BROWSER_TOKEN: access.token,
      PLAYWRIGHT_BROWSERS_PATH: "/workspace/lux-browser/browsers",
    },
  };
  return { tool, environment };
}
