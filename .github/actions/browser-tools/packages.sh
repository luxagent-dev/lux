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
import apt, hashlib, pathlib, re, subprocess, sys
cache = pathlib.Path(sys.argv[1])
wanted = {path.name.split("_")[0] for path in cache.glob("*.deb")}
allowed = {}
def allow(name, version, architecture, sha256):
    allowed.setdefault(f"{name}_{version.replace(':', '%3a')}_{architecture}.deb", set()).add(sha256)
for release in (cache / "lists").glob("*_InRelease"):
    signed = subprocess.run(["gpgv", "--keyring", sys.argv[2], "--output", "-", release], capture_output=True)
    if signed.returncode:
        continue
    for sha256, path in re.findall(r"^ ([0-9a-f]{64}) +\d+ (\S+/Packages)$", signed.stdout.decode(), re.M):
        index = release.with_name(release.name[:-len("InRelease")] + path.replace("/", "_"))
        if not index.is_file() or hashlib.sha256(index.read_bytes()).hexdigest() != sha256:
            continue
        for entry in index.read_text().split("\n\n"):
            if entry.partition("\n")[0].removeprefix("Package: ") not in wanted:
                continue
            field = dict(re.findall(r"^(Package|Version|Architecture|SHA256): (.+)$", entry, re.M))
            if len(field) == 4:
                allow(*(field[key] for key in ("Package", "Version", "Architecture", "SHA256")))
packages = apt.Cache()
for path in cache.glob("*.deb"):
    name = path.name.split("_")[0]
    version = packages[name].candidate if name in packages else None
    if version:
        allow(name, version.version, version.architecture, version.sha256)
    if path.is_file() and not path.is_symlink():
        with path.open("rb") as file:
            if hashlib.file_digest(file, "sha256").hexdigest() in allowed.get(path.name, ()):
                continue
    path.unlink()
PY
}
count() { find "$cache" -maxdepth 1 -name '*.deb' | wc -l; }
restored=$(count)
verify_cache

# An exact cache holds all the packages that this job installed on this runner
# image before. If a signed index lists every one of them, install them
# without APT, which would need 10 to 15 seconds to choose the same packages.
if [[ "${LUX_APT_EXACT:-}" == true && "$restored" -gt 0 && "$(count)" -eq "$restored" ]]; then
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
