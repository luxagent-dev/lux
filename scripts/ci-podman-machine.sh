#!/usr/bin/env bash
set -euo pipefail

if [[ "${GITHUB_ACTIONS:-}" != true ]]; then
  echo "The CI container host requires a GitHub Actions job." >&2
  exit 1
fi
if [[ "${RUNNER_OS:-}" == Linux ]]; then
  exit 0
fi
if [[ "${RUNNER_OS:-}" != macOS || -z "${RUNNER_TEMP:-}" ]]; then
  echo "The CI container host requires macOS and a job directory." >&2
  exit 1
fi

machine="${LUX_PODMAN_MACHINE:-lux-podman}"
connection="${LUX_PODMAN_CONNECTION:-$machine}"
marker="$RUNNER_TEMP/lux-ci-machine-started"
case "${1:-}" in
  start)
    state="$(podman machine inspect "$machine" --format '{{.State}}')"
    if [[ "$state" != running ]]; then
      # The runner must not kill a shared VM during its orphan-process cleanup.
      RUNNER_TRACKING_ID= podman machine start "$machine"
      printf '%s\n' "$machine" > "$marker"
    fi
    ;;
  stop)
    if [[ -f "$marker" ]]; then
      [[ "$(cat "$marker")" == "$machine" ]]
      if [[ -z "$(podman --connection "$connection" ps -q)" ]]; then
        if ! podman machine ssh "$machine" sudo fstrim -a; then
          echo "Could not release unused VM disk blocks." >&2
        fi
        podman machine stop "$machine"
      else
        echo "The container host is still in use; keep it running."
      fi
      rm "$marker"
    fi
    ;;
  *)
    echo "Use start or stop for the CI container host." >&2
    exit 1
    ;;
esac
