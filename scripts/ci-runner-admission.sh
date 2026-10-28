#!/usr/bin/env bash
set -euo pipefail

available="$(df -Pk "${RUNNER_TEMP:-/tmp}" | awk 'NR == 2 {print $4}')"
if [[ ! "$available" =~ ^[0-9]+$ || "$available" -lt $((6 * 1024 * 1024)) ]]; then
  echo "CI needs at least 6 GiB of free disk space." >&2
  exit 1
fi
echo "CI disk space check passed."
