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
keyring=/usr/share/keyrings/ubuntu-archive-keyring.gpg
apt=(apt-get -o Acquire::Retries=0 -o Acquire::Languages=none
  -o "Dir::Cache::archives=$cache" -o APT::Keep-Downloaded-Packages=true)
install=(install -y --no-install-recommends --no-remove "$@")

# APT can reuse an archive based on its size. Check restored files against the
# runner's signed index before giving them to APT. Ubuntu may have published
# newer packages since the runner image was made, so the cache also keeps the
# index they came from. It counts only if Ubuntu's own key signed it.
verify_cache() {
  compgen -G "$cache/*.deb" >/dev/null || return 0
  /usr/bin/python3 -I - "$cache" "$keyring" <<'PY'
import hashlib, pathlib, re, subprocess, sys
cache = pathlib.Path(sys.argv[1])
# Every package goes unless a signed index lists its content under its name.
unproven = {}
for path in cache.glob("*.deb"):
    sha256 = b""
    if path.is_file() and not path.is_symlink():
        sha256 = hashlib.sha256(path.read_bytes()).hexdigest().encode()
    unproven.setdefault(sha256, {})[path.name] = path
indexes = list(pathlib.Path("/var/lib/apt/lists").glob("*_Packages"))
for release in (cache / "lists").glob("*_InRelease"):
    signed = subprocess.run(["gpgv", "--keyring", sys.argv[2], "--output", "-", release], capture_output=True)
    if signed.returncode:
        continue
    for sha256, path in re.findall(r"^ ([0-9a-f]{64}) +\d+ (\S+/Packages)$", signed.stdout.decode(), re.M):
        index = release.with_name(release.name[:-len("InRelease")] + path.replace("/", "_"))
        if index.is_file() and hashlib.sha256(index.read_bytes()).hexdigest() == sha256:
            indexes.append(index)
for index in indexes:
    # In an entry the name, version and architecture come before the hash.
    before, *rest = index.read_bytes().split(b"\nSHA256: ")
    for after in rest:
        paths = unproven.get(after[:64])
        if paths:
            entry = before.rpartition(b"\n\n")[2].decode()
            field = dict(re.findall(r"^(Package|Version|Architecture): (.+)$", entry, re.M))
            paths.pop(f"{field['Package']}_{field['Version'].replace(':', '%3a')}_{field['Architecture']}.deb", None)
        before = after
for paths in unproven.values():
    for path in paths.values():
        path.unlink()
PY
}
count() { find "$cache" -maxdepth 1 -name '*.deb' | wc -l; }
restored=$(count)

# This package is only font files. Unpacking it takes no time, while dpkg first
# reads its database of 220,000 files, for up to 15 seconds on a new machine.
if [[ "$*" == fonts-liberation && "$restored" -eq 1 ]]; then
  font=$(echo "$cache"/*.deb)
  if echo "065c2ab1abc9108b17d401016dc594b79750904390f095845c93bb06e1153acc  $font" | sha256sum --check --status; then
    sudo dpkg-deb --extract "$font" /
    sudo fc-cache /usr/share/fonts/truetype/liberation
    exit 0
  fi
fi
verify_cache

# Fonts and ffmpeg work once their files are in place and indexed, which takes
# under a second. dpkg needs up to 10. Other packages need their setup scripts.
unpack() {
  local name libraries="/usr/lib/$(uname -m)-linux-gnu"
  for name; do
    [[ "$name" =~ ^(x?fonts-.+|ffmpeg)$ ]] || return 1
  done
  printf '%s\0' "$cache"/*.deb | sudo xargs -0 -P4 -I{} dpkg-deb --extract {} / || return 1
  # These two would register themselves in the library path.
  printf '%s\n' "$libraries/blas" "$libraries/lapack" | sudo tee /etc/ld.so.conf.d/lux-ffmpeg.conf >/dev/null
  sudo ldconfig && sudo fc-cache || return 1
  [[ " $* " != *" ffmpeg "* ]] || ffmpeg -version >/dev/null
}

# An exact cache holds all the packages that this job installed on this runner
# image before. If a signed index lists every one of them, install them
# without APT, which would need 10 to 15 seconds to choose the same packages.
if [[ "${LUX_APT_EXACT:-}" == true && "$restored" -gt 0 && "$(count)" -eq "$restored" ]]; then
  if unpack "$@"; then exit 0; fi
  if sudo dpkg --force-unsafe-io -i "$cache"/*.deb; then exit 0; fi
fi

if ! sudo timeout -k 2s 20s "${apt[@]}" --download-only "${install[@]}"; then
  # Refresh stale lists on a different mirror, without changing system sources.
  sources=$(mktemp --suffix=.list)
  trap 'rm -f "$sources"' EXIT
  for suite in noble noble-updates noble-security; do
    echo "deb [signed-by=$keyring] $mirror $suite main universe" >> "$sources"
  done
  apt+=(-o "Dir::Etc::sourcelist=$sources" -o Dir::Etc::sourceparts=- -o APT::Get::List-Cleanup=false)
  sudo timeout -k 2s 30s "${apt[@]}" update --error-on=any
  sudo timeout -k 2s 120s "${apt[@]}" --download-only "${install[@]}"
  # Without these the next job only takes the slower way.
  rm -rf "$cache/lists"
  mkdir "$cache/lists"
  cp /var/lib/apt/lists/*ubuntu*_{InRelease,Packages} "$cache/lists/" || true
fi
# Only download steps can switch mirrors. Never interrupt or repeat dpkg.
sudo "${apt[@]}" --no-download "${install[@]}"
