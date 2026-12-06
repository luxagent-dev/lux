#!/usr/bin/env bash
set -euo pipefail

export DEBIAN_FRONTEND=noninteractive

NODE_VERSION="24.19.0"
BUN_VERSION="1.4.5"

# Ensure ~/.bashrc exports apply in non-interactive shells.
touch "$HOME/.bashrc"
sed -i '/case \$- in/,/esac/d' "$HOME/.bashrc" 2>/dev/null || true

append_bashrc() {
  local line="$1"
  grep -qxF "$line" "$HOME/.bashrc" || echo "$line" >> "$HOME/.bashrc"
}

# 1. Node.js 24.x
if ! command -v node >/dev/null 2>&1 || [[ "$(node -v)" != "v${NODE_VERSION}" ]]; then
  NVM_DIR="${NVM_DIR:-/opt/nvm}"
  if [[ ! -s "$NVM_DIR/nvm.sh" && -s "$HOME/.nvm/nvm.sh" ]]; then
    NVM_DIR="$HOME/.nvm"
  fi
  if [[ -s "$NVM_DIR/nvm.sh" ]]; then
    # nvm.sh is not nounset-clean.
    set +u
    # shellcheck disable=SC1091
    source "$NVM_DIR/nvm.sh"
    nvm install "$NODE_VERSION"
    nvm alias default "$NODE_VERSION"
    set -u
    NODE_BIN_DIR="$(dirname "$(command -v node)")"
    if [[ -w "$NVM_DIR" ]]; then
      ln -sfn "$(dirname "$NODE_BIN_DIR")" "$NVM_DIR/current"
    fi
    append_bashrc "export PATH=\"$NODE_BIN_DIR:\$PATH\""
  fi
fi

# 2. Bun 1.4.5
export BUN_INSTALL="${BUN_INSTALL:-$HOME/.bun}"
export PATH="$BUN_INSTALL/bin:$PATH"
append_bashrc 'export BUN_INSTALL="$HOME/.bun"'
append_bashrc 'export PATH="$BUN_INSTALL/bin:$PATH"'

if ! command -v bun >/dev/null 2>&1 || [[ "$(bun --version)" != "$BUN_VERSION" ]]; then
  curl -fsSL https://bun.sh/install | bash -s "bun-v${BUN_VERSION}"
fi

# 3. System packages (Linux)
if [[ "$(uname -s)" == "Linux" ]] && command -v apt-get >/dev/null 2>&1; then
  missing=()
  for entry in \
    ffmpeg:ffmpeg \
    podman:podman \
    pasta:passt \
    slirp4netns:slirp4netns \
    fuse-overlayfs:fuse-overlayfs \
    newuidmap:uidmap; do
    cmd="${entry%%:*}"
    pkg="${entry#*:}"
    if ! command -v "$cmd" >/dev/null 2>&1; then
      missing+=("$pkg")
    fi
  done
  if ! compgen -G "/usr/lib/postgresql/*/bin/postgres" >/dev/null 2>&1 && ! command -v postgres >/dev/null 2>&1; then
    missing+=(postgresql)
  fi

  if [[ ${#missing[@]} -gt 0 ]]; then
    sudo apt-get -o Acquire::Retries=3 -o Acquire::http::Timeout=30 update
    sudo apt-get -o Acquire::Retries=3 -o Acquire::http::Timeout=30 install --no-install-recommends -y "${missing[@]}"
  fi

  PG_BIN="$(ls -1 /usr/lib/postgresql/*/bin/postgres 2>/dev/null | sort -V | tail -n 1 || true)"
  if [[ -n "$PG_BIN" ]]; then
    PG_BIN_DIR="$(dirname "$PG_BIN")"
    export PATH="$PG_BIN_DIR:$PATH"
    append_bashrc "export PATH=\"$PG_BIN_DIR:\$PATH\""
  fi

  # Configure rootless Podman for container/overlayfs cloud VMs.
  USER_NAME="$(id -un)"
  if [[ -f /etc/subuid ]] && ! grep -q "^${USER_NAME}:" /etc/subuid; then
    sudo usermod --add-subuids 100000-165535 --add-subgids 100000-165535 "$USER_NAME"
  fi
  mkdir -p "$HOME/.config/containers"
  if [[ ! -f "$HOME/.config/containers/storage.conf" ]]; then
    cat > "$HOME/.config/containers/storage.conf" <<'EOF'
[storage]
driver = "overlay"

[storage.options.overlay]
mount_program = "/usr/bin/fuse-overlayfs"
EOF
  fi
  if [[ ! -f "$HOME/.config/containers/containers.conf" ]]; then
    cat > "$HOME/.config/containers/containers.conf" <<'EOF'
[engine]
cgroup_manager = "cgroupfs"
events_logger = "file"
EOF
  fi
  podman system migrate >/dev/null 2>&1 || true
fi

# 4. Locked JS/TS dependencies
bun install --frozen-lockfile

# 5. Playwright Chromium headless shell
node node_modules/playwright/cli.js install --only-shell chromium
if [[ -e /proc/sys/kernel/apparmor_restrict_unprivileged_userns ]]; then
  if [[ "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns)" != "0" ]]; then
    sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0
  fi
fi

smoke='import {chromium} from "playwright"; const browser = await chromium.launch(); await browser.close();'
log="$(mktemp)"
trap 'rm -f -- "$log"' EXIT
if ! node --input-type=module -e "$smoke" 2>"$log"; then
  cat "$log" >&2
  if ! grep -Eq 'Host system is missing dependencies|error while loading shared libraries|Missing libraries:' "$log"; then
    exit 1
  fi
  node node_modules/playwright/cli.js install-deps chromium
  node --input-type=module -e "$smoke"
fi
