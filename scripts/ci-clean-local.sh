#!/bin/bash
set -euo pipefail

if [[ "${GITHUB_ACTIONS:-}" != true || "${RUNNER_OS:-}" != Linux ]]; then
  echo "Local test cleanup requires a Linux GitHub Actions job." >&2
  exit 1
fi
cd "$(dirname "$0")/.."
if [[ "$(pwd -P)" != "$(realpath "$GITHUB_WORKSPACE")" ]]; then
  echo "Local test cleanup requires the job workspace." >&2
  exit 1
fi
instance="$(node -e 'const {createHash}=require("node:crypto"); process.stdout.write("lux-local-"+createHash("sha256").update(process.cwd()).digest("hex").slice(0,16))')"
container_ids="$(podman ps -aq --filter "label=lux_instance=$instance")"
if [[ -n "$container_ids" ]]; then
  mapfile -t containers <<< "$container_ids"
  podman rm --force "${containers[@]}"
fi
volume_names="$(podman volume ls -q --filter "label=lux_instance=$instance")"
if [[ -n "$volume_names" ]]; then
  mapfile -t volumes <<< "$volume_names"
  podman volume rm "${volumes[@]}"
fi
