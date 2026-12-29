import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type {
  AgentToolParam,
  EnvironmentParam,
} from "openai/resources/beta/agents/agents";
import { ensure } from "./domain.ts";
import type { NativeApiToken } from "./native-api-tokens.ts";

export type NativeBrowserAccess = {
  origin: string;
  runId: string;
  token: string;
  apiTokens?: NativeApiToken[];
};
export const NATIVE_PLAYWRIGHT_VERSION = "1.66.1";
export const nativeBrowserLauncher = [
  "#!/bin/sh",
  "set -eu",
  'if [ "$(id -u)" = 0 ] && { [ "${1:-}" = --check ] || node -e \'process.exit(JSON.parse(require("node:fs").readFileSync(process.env.LUX_BROWSER_STARTUP_STATUS,"utf8")).ready ? 0 : 1)\'; }; then exec runuser -u lux-browser -- node /workspace/lux-browser/server.cjs "$@"; fi',
  'exec node /workspace/lux-browser/server.cjs "$@"',
].join("\n");

// A provisioning error must reach the agent's diagnostic tools and artifacts.
// This handoff records failure; only a successful browser check grants readiness.
export function nativeBrowserSetupCommand(
  script = nativeBrowserSetup,
  outputDirectory = "/workspace/outputs/browser",
) {
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  return [
    "mkdir -p " + quote(outputDirectory),
    "if sh <<'LUX_BROWSER_SETUP' >" +
      quote(outputDirectory + "/setup.log") +
      " 2>&1",
    script,
    "LUX_BROWSER_SETUP",
    "then :; else",
    "status=$?",
    "node --input-type=commonjs - " +
      quote(outputDirectory) +
      " \"$status\" <<'LUX_BROWSER_STATUS'",
    'const fs=require("node:fs"),path=require("node:path"),directory=process.argv[2];',
    'const error=fs.readFileSync(path.join(directory,"setup.log"),"utf8").slice(-8000);',
    'fs.writeFileSync(path.join(directory,"browser-startup.json"),JSON.stringify({ready:false,exitCode:Number(process.argv[3]),error}));',
    "LUX_BROWSER_STATUS",
    "fi",
  ].join("\n");
}
// The server starts the browser with this package. A sandbox can have another
// Playwright on its path, which downloads a browser that this one can't use.
const playwright = "node /workspace/lux-browser/node_modules/playwright/cli.js";
export const nativeBrowserSetup = [
  "set -eu",
  "mkdir -p /workspace/lux-browser/node_modules",
  'ln -sfn "$(npm root -g)/playwright" /workspace/lux-browser/node_modules/playwright',
  // On its first start, Chromium reads every font to build its own index. That
  // is hundreds of megabytes, so read them from disk during the download.
  "find /usr/share/fonts -type f -exec cat {} + >/dev/null 2>&1 &",
  // Sandboxes usually have every system package already, and installing them
  // again takes seconds. A newer version of one is not a missing package. The
  // check reads only the disk, so it runs while the browser downloads.
  `${playwright} install --only-shell chromium ffmpeg &`,
  "download=$!",
  "printf 'APT::Get::Upgrade \"false\";\\n' >/workspace/lux-browser/apt.conf",
  `APT_CONFIG=/workspace/lux-browser/apt.conf ${playwright} install-deps --dry-run chromium || ${playwright} install-deps chromium`,
  'wait "$download"',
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
    allowed_tools: [
      "browser",
      "http_request",
      "read_evidence",
      "register_cleanup",
      "verify_cleanup",
    ],
    transport: {
      type: "stdio",
      command: "/bin/sh",
      args: ["/workspace/lux-browser/start.sh"],
      cwd: "/workspace/lux-browser",
      env: { NODE_USE_ENV_PROXY: "1" },
      env_vars: [
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "NO_PROXY",
        "http_proxy",
        "https_proxy",
        "no_proxy",
        "NODE_EXTRA_CA_CERTS",
        "SSL_CERT_FILE",
        "SSL_CERT_DIR",
        "LUX_BROWSER_ORIGIN",
        "LUX_BROWSER_RUN_ID",
        "LUX_BROWSER_TOKEN",
        "LUX_TEST_USERNAME",
        "LUX_TEST_PASSWORD",
        "PLAYWRIGHT_BROWSERS_PATH",
        "LUX_BROWSER_STARTUP_STATUS",
        ...(access.apiTokens?.length
          ? [
              "LUX_API_TOKENS",
              ...access.apiTokens.map((token) => token.variable),
            ]
          : []),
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
      system: ["passwd", "util-linux", "libnss3-tools"],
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
      { command: nativeBrowserSetupCommand(), cwd: "/workspace/lux-browser" },
    ],
    env: {
      LUX_BROWSER_ORIGIN: access.origin,
      LUX_BROWSER_RUN_ID: access.runId,
      LUX_BROWSER_TOKEN: access.token,
      PLAYWRIGHT_BROWSERS_PATH: "/workspace/lux-browser/browsers",
      LUX_BROWSER_STARTUP_STATUS:
        "/workspace/outputs/browser/browser-startup.json",
      ...(access.apiTokens?.length
        ? { LUX_API_TOKENS: JSON.stringify(access.apiTokens) }
        : {}),
    },
  };
  return { tool, environment };
}
