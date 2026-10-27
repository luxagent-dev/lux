#!/usr/bin/env bash
set -euo pipefail
npx playwright install --with-deps --only-shell chromium
sudo apt-get -o Acquire::Retries=3 -o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30 install -y ffmpeg
sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0
