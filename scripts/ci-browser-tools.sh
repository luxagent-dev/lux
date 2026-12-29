#!/usr/bin/env bash
set -euo pipefail
# Starts a browser, and installs its system libraries once if they are missing.
check_browser() {
  local browser=$1
  local smoke="import {$browser} from \"playwright\"; const browser = await $browser.launch(); await browser.close();"
  log="$(mktemp)"
  trap 'rm -- "$log"' EXIT
  if node --input-type=module -e "$smoke" 2>"$log"; then
    return
  fi
  cat "$log" >&2
  if [[ "${LUX_OFFLINE_BROWSER_TOOLS:-}" == 1 ]]; then
    return 1
  fi
  # Hosted runners already launch both browsers. Keep Playwright's missing
  # library names in the log and leave local and mini repair unchanged.
  if [[ "${RUNNER_ENVIRONMENT:-}" == github-hosted ]]; then
    exit 1
  fi
  if ! grep -Eq 'Host system is missing dependencies|error while loading shared libraries|Missing libraries:' "$log"; then
    exit 1
  fi
  node node_modules/playwright/cli.js install-deps "$browser"
  node --input-type=module -e "$smoke"
}
# The isolated backup image already has browsers and their libraries.
if [[ "${LUX_OFFLINE_BROWSER_TOOLS:-}" == 1 ]]; then
  case "${1:-full}" in
    firefox) check_browser firefox ;;
    browser|pages) check_browser chromium ;;
    *) echo "Unsupported offline browser setup: ${1:-full}" >&2; exit 1 ;;
  esac
  exit 0
fi
# Only the tests that use Firefox need it, so test-suite.mjs asks for it.
if [[ "${1:-full}" == firefox ]]; then
  node node_modules/playwright/cli.js install firefox
  check_browser firefox
  exit 0
fi
if [[ "$(uname -s)" == Darwin ]]; then
  command -v ffmpeg >/dev/null
  command -v podman >/dev/null
  test -x '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  node node_modules/playwright/cli.js install --only-shell chromium
  exit 0
fi

missing=()
tools=()
if [[ "${1:-full}" != container ]]; then
  tools+=(certutil:libnss3-tools)
fi
if [[ "${1:-full}" == full ]]; then
  tools+=(ffmpeg:ffmpeg)
fi
if [[ "${1:-full}" != browser && "${1:-full}" != pages ]]; then
  tools+=(podman:podman pasta:passt slirp4netns:slirp4netns)
fi
for tool in "${tools[@]-}"; do
  [[ -n "$tool" ]] || continue
  if ! command -v "${tool%%:*}" >/dev/null; then
    missing+=("${tool#*:}")
  fi
done
if [[ "${RUNNER_ENVIRONMENT:-}" == github-hosted ]]; then
  if [[ "${1:-full}" == pages ]]; then
    # Keep the Playwright font set for checks that measure text. Liberation
    # ships on x64 but not arm64. APT pulls in xfonts-utils and encodings.
    for font in fonts-{freefont-ttf,ipafont-gothic,liberation,noto-color-emoji,tlwg-loma-otf,unifont,wqy-zenhei} xfonts-{cyrillic,scalable}; do
      if [[ "$(dpkg-query -W -f='${Status}' "$font" 2>/dev/null)" != "install ok installed" ]]; then
        missing+=("$font")
      fi
    done
  fi
  if [[ ${#missing[@]} -gt 0 ]]; then
    bash .github/actions/browser-tools/packages.sh "${missing[@]}"
  fi
elif [[ ${#missing[@]} -gt 0 ]]; then
  apt=(sudo apt-get -o Acquire::Retries=0 -o Acquire::http::Timeout=15 -o Acquire::https::Timeout=15)
  if [[ -n "${LUX_APT_CACHE:-}" ]]; then
    mkdir -p "$LUX_APT_CACHE/partial"
    apt+=(-o "Dir::Cache::archives=$LUX_APT_CACHE" -o APT::Keep-Downloaded-Packages=true)
  fi
  "${apt[@]}" update
  "${apt[@]}" install --no-install-recommends -y "${missing[@]}"
fi

if [[ "${1:-full}" == container ]]; then
  exit 0
fi
node node_modules/playwright/cli.js install --only-shell chromium
sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0
check_browser chromium
