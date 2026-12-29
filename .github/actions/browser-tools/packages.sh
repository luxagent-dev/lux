#!/usr/bin/env bash
# GitHub's Ubuntu images include signed package indexes. Use them first.
# A slow mirror can keep an idle timeout alive with a trickle of bytes.
set -euo pipefail
case "$(dpkg --print-architecture)" in
  amd64) mirror=https://archive.ubuntu.com/ubuntu ;;
  arm64) mirror=https://mirrors.ocf.berkeley.edu/ubuntu-ports ;;
  *) echo "Unsupported Ubuntu architecture" >&2; exit 1 ;;
esac

cache=${LUX_APT_CACHE:-"$RUNNER_TEMP/lux-apt-cache"}
mkdir -p "$cache/partial"
apt=(apt-get -o Acquire::Retries=0 -o Acquire::Languages=none
  -o "Dir::Cache::archives=$cache" -o APT::Keep-Downloaded-Packages=true)
install=(install -y --no-install-recommends --no-remove "$@")

# APT can reuse an archive based on its size. Check restored files against
# the candidate in the runner's signed index before giving them to APT.
verify_cache() {
  compgen -G "$cache/*.deb" >/dev/null || return 0
  /usr/bin/python3 - "$cache" <<'PY'
import apt, hashlib, pathlib, sys
packages = apt.Cache()
for path in pathlib.Path(sys.argv[1]).glob("*.deb"):
    name = path.name.split("_")[0]
    version = packages[name].candidate if name in packages else None
    if version and path.is_file() and path.name == f"{name}_{version.version.replace(':', '%3a')}_{version.architecture}.deb" and not path.is_symlink():
        with path.open("rb") as file:
            if hashlib.file_digest(file, "sha256").hexdigest() == version.sha256:
                continue
    path.unlink()
PY
}
count() { find "$cache" -maxdepth 1 -name '*.deb' | wc -l; }
restored=$(count)
verify_cache

# An exact cache holds all the packages that this job installed on this runner
# image before. If every one of them matches the signed index, install them
# without APT, which would need 10 to 15 seconds to choose the same packages.
if [[ "${LUX_APT_EXACT:-}" == true && "$restored" -gt 0 && "$(count)" -eq "$restored" ]]; then
  if sudo dpkg --force-unsafe-io -i "$cache"/*.deb; then exit 0; fi
fi

if ! sudo timeout -k 2s 20s "${apt[@]}" --download-only "${install[@]}"; then
  # Refresh stale lists on a different mirror, without changing system sources.
  sources=$(mktemp --suffix=.list)
  trap 'rm -f "$sources"' EXIT
  for suite in noble noble-updates noble-security; do
    echo "deb [signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg] $mirror $suite main universe" >> "$sources"
  done
  apt+=(-o "Dir::Etc::sourcelist=$sources" -o Dir::Etc::sourceparts=- -o APT::Get::List-Cleanup=false)
  sudo timeout -k 2s 30s "${apt[@]}" update --error-on=any
  sudo timeout -k 2s 120s "${apt[@]}" --download-only "${install[@]}"
fi
# Only download steps can switch mirrors. Never interrupt or repeat dpkg.
sudo "${apt[@]}" --no-download "${install[@]}"
