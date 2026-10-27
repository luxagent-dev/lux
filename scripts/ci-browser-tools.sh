#!/usr/bin/env bash
set -euo pipefail
if [ -f /etc/apt/apt-mirrors.txt ]; then
  sudo sed -i 's|http://azure.archive.ubuntu.com/ubuntu|https://archive.ubuntu.com/ubuntu|g' /etc/apt/apt-mirrors.txt
fi
npx playwright install --with-deps --only-shell chromium
sudo apt-get -o Acquire::Retries=3 -o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30 install -y ffmpeg
sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0
