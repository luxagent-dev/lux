#!/bin/bash
set -euo pipefail

if [[ "${GITHUB_ACTIONS:-}" != true || ( "${RUNNER_OS:-}" != Linux && "${RUNNER_OS:-}" != macOS ) ]]; then
  echo "Local test cleanup requires a Linux or macOS GitHub Actions job." >&2
  exit 1
fi
cd "$(dirname "$0")/.."
if [[ "$(pwd -P)" != "$(realpath "$GITHUB_WORKSPACE")" ]]; then
  echo "Local test cleanup requires the job workspace." >&2
  exit 1
fi
if [[ "${1:-}" == build ]]; then
  node --input-type=module - <<'JS'
  import {rm} from 'node:fs/promises';
  for (const path of ['node_modules','dist','.next','worker.oci'])
    await rm(path,{recursive:true,force:true});
JS
  exit 0
fi
instance="$(node -e 'const {createHash}=require("node:crypto"); process.stdout.write("lux-local-"+createHash("sha256").update(process.cwd()).digest("hex").slice(0,16))')"
engine=(podman)
if [[ -n "${LUX_PODMAN_CONNECTION:-}" ]]; then
  engine+=(--connection "$LUX_PODMAN_CONNECTION")
fi
container_ids="$("${engine[@]}" ps -aq --filter "label=lux_instance=$instance")"
# Parallel worker scenarios own these instances. See workerCaseInstance().
for scenario in pause continuation lifecycle report; do
  owned="$(node -e 'const {createHash}=require("node:crypto"); process.stdout.write("lux-local-"+createHash("sha256").update(process.argv[1]).digest("hex").slice(0,16))' "$instance-$scenario")"
  ids="$("${engine[@]}" ps -aq --filter "label=lux_instance=$owned")"
  if [[ -n "$ids" ]]; then
    container_ids="${container_ids:+$container_ids$'\n'}$ids"
  fi
done
if [[ -n "$container_ids" ]]; then
  containers=()
  while IFS= read -r id; do containers+=("$id"); done <<< "$container_ids"
  "${engine[@]}" rm --force "${containers[@]}"
fi
volume_names="$("${engine[@]}" volume ls -q --filter "label=lux_instance=$instance")"
if [[ -n "$volume_names" ]]; then
  volumes=()
  while IFS= read -r name; do volumes+=("$name"); done <<< "$volume_names"
  "${engine[@]}" volume rm "${volumes[@]}"
fi
network_names="$("${engine[@]}" network ls -q --filter "label=lux_instance=$instance")"
if [[ -n "$network_names" ]]; then
  networks=()
  while IFS= read -r name; do networks+=("$name"); done <<< "$network_names"
  "${engine[@]}" network rm "${networks[@]}"
fi
if "${engine[@]}" image exists "$instance-worker"; then
  "${engine[@]}" image rm --no-prune "$instance-worker"
fi
