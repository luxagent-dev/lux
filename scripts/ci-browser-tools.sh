#!/usr/bin/env bash
set -euo pipefail
if [[ "$(uname -s)" == Darwin ]]; then
  command -v ffmpeg >/dev/null
  command -v podman >/dev/null
  test -x '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  npx --no-install playwright install --only-shell chromium
  exit 0
fi

missing=()
for tool in podman:podman pasta:passt slirp4netns:slirp4netns ffmpeg:ffmpeg; do
  if ! command -v "${tool%%:*}" >/dev/null; then
    missing+=("${tool#*:}")
  fi
done
apt=(sudo apt-get -o Acquire::Retries=1 -o Acquire::http::Timeout=15 -o Acquire::https::Timeout=15)
if [[ ${#missing[@]} -gt 0 ]]; then
  if ! "${apt[@]}" install --no-install-recommends -y "${missing[@]}"; then
    "${apt[@]}" update
    "${apt[@]}" install --no-install-recommends -y "${missing[@]}"
  fi
fi

npx --no-install playwright install --only-shell chromium
sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0
smoke='import {chromium} from "playwright"; const browser = await chromium.launch(); await browser.close();'
log="$(mktemp)"
trap 'rm -- "$log"' EXIT
if node --input-type=module -e "$smoke" 2>"$log"; then
  exit 0
fi
cat "$log" >&2
if ! grep -Eq 'Host system is missing dependencies|error while loading shared libraries|Missing libraries:' "$log"; then
  exit 1
fi
npx --no-install playwright install-deps chromium
node --input-type=module -e "$smoke"
