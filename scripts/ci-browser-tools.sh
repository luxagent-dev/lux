#!/usr/bin/env bash
set -euo pipefail
if [[ "$(uname -s)" == Darwin ]]; then
  command -v ffmpeg >/dev/null
  command -v podman >/dev/null
  test -x '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  npx --no-install playwright install --only-shell chromium
  exit 0
fi
if [ -f /etc/apt/apt-mirrors.txt ]; then
  sudo sed -i 's|http://azure.archive.ubuntu.com/ubuntu|https://archive.ubuntu.com/ubuntu|g' /etc/apt/apt-mirrors.txt
fi
sudo apt-get -o Acquire::Retries=3 -o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30 update
sudo apt-get -o Acquire::Retries=3 -o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30 install -y podman passt slirp4netns ffmpeg
npx --no-install playwright install --with-deps --only-shell chromium
sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0
