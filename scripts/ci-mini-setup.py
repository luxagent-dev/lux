#!/usr/bin/env python3
"""Install Lux's bounded GitHub Actions runner pool in the existing l9-ci VM.

Use a new directory for each new registration. For repeat setup, keep the
registered directory and its matching .runner file in place. Setup uses
bin/runsvc.sh from that directory to restore the service start script.

Before merging the store change, finish outstanding retries and prepare an empty
sibling of STORE with the suffix -control. The control and production jobs
must share its owner account. Use mode 0700 and a parent owned by root or
that account without group or other write access. Keep old receipts separate.

If the folder is lost, restore it and its contents before retrying a release.
A confirmed first-attempt skip returns the changes to pending. For an uncertain
deployment, reconcile the original run after restoring its receipts.
"""
import json
import plistlib
import shlex
import shutil
import subprocess
import sys
from pathlib import Path

REPOSITORY = "luxagent-dev/lux"
VM = "l9-ci"
RUNNERS = {
    "lux-mini-control": ["lux-mini-control"],
    "lux-mini-ci-1": ["lux-mini-arm64"],
    "lux-mini-ci-2": ["lux-mini-arm64"],
    "lux-mini-ci-3": ["lux-mini-arm64"],
    "lux-mini-feedback": ["lux-mini-feedback"],
    "lux-mini-app-build": ["lux-mini-build-arm64"],
}
# Release builds read deployment credentials before a candidate reaches main.
# Their account is separate from pull request code and from the queue's key.
# Setup installs every package, because apt-get through sudo is equivalent to root.
ACCOUNTS = {
    "lux-mini-control": "lux-actions",
    "lux-mini-app-build": "lux-app-build",
}
# Pull request checks and release control are short, and someone is waiting for
# them. They come before release tests when the machine is busy.
FAST = ["lux-mini-feedback", "lux-mini-control"]
# CI artifacts stay on this machine instead of GitHub's monthly artifact quota.
# Every Lux runner account joins one group that owns the shared store.
STORE = "/srv/lux-ci-store"
STORE_GROUP = "lux-ci"


def github(path, *arguments):
    return json.loads(subprocess.check_output(["gh", "api", path, *arguments]))


def guest(script):
    result = subprocess.run(
        ["limactl", "shell", VM, "--", "sudo", "bash", "-se"],
        input="cd /\n" + script, text=True, capture_output=True, timeout=600,
    )
    if result.returncode:
        raise RuntimeError(result.stderr[-2000:] or result.stdout[-2000:])
    return result.stdout


def compress_swap():
    """Compress memory pages before they go to the swap disk.

    A release needs more memory than the VM has, and used to write about 16 GB
    to swap. The shrinker stays off because it moves compressed pages to disk
    long before the pool is full. These settings use no disk and need no restart.
    Undo: systemctl disable --now lux-compressed-swap.service
    """
    guest("""
cat > /etc/systemd/system/lux-compressed-swap.service <<'UNIT'
[Unit]
Description=Compress memory pages before they reach the swap disk
[Service]
Type=oneshot
RemainAfterExit=yes
WorkingDirectory=/sys/module/zswap/parameters
ExecStart=/bin/sh -ec 'modprobe lz4; echo lz4 > compressor; echo zsmalloc > zpool; echo 30 > max_pool_percent; echo N > shrinker_enabled; echo Y > enabled'
ExecStop=/bin/sh -c 'echo N > enabled'
[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable lux-compressed-swap.service
systemctl restart lux-compressed-swap.service
cd /sys/module/zswap/parameters
test "$(cat enabled compressor zpool shrinker_enabled | tr '\\n' ' ')" = "Y lz4 zsmalloc N "
""")
    print("Configured compressed swap")


def main():
    # Never create a VM, enlarge a disk, or start an unrelated stopped VM.
    instances = subprocess.check_output(["limactl", "list", "--json"], text=True)
    assert any(json.loads(line).get("name") == VM and
               json.loads(line).get("status") == "Running"
               for line in instances.splitlines() if line.strip()), "Start the existing l9-ci VM first."
    assert shutil.disk_usage(Path.home()).free > 3_000_000_000, "CI needs at least 3 GB free on the Mac mini."
    downloads = github(f"repos/{REPOSITORY}/actions/runners/downloads")
    archive = next(item for item in downloads if item["os"] == "linux" and item["architecture"] == "arm64")
    guest(f"""
test "$(uname -m)" = aarch64
test "$(awk '/MemTotal:/ {{print $2}}' /proc/meminfo)" -ge 5242880
test "$(df -Pk / | awk 'NR == 2 {{print $4}}')" -gt 3145728
install -d -m 700 /var/cache/lux-actions
cd /var/cache/lux-actions
curl -fsSL {shlex.quote(archive['download_url'])} -o runner.tar.gz
printf '%s\\n' {shlex.quote(archive['sha256_checksum'] + '  runner.tar.gz')} | sha256sum -c -
apt-get update -qq
apt-get -o DPkg::Lock::Timeout=60 install -y --no-install-recommends crun ffmpeg libnss3-tools podman passt slirp4netns libnss3 libnspr4 libdbus-1-3 libatk1.0-0t64 libatk-bridge2.0-0t64 libcups2t64 libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libgbm1 libasound2t64 fonts-liberation fonts-noto-color-emoji
getent group {STORE_GROUP} >/dev/null || groupadd --system {STORE_GROUP}
install -d -o root -g {STORE_GROUP} -m 2770 {STORE}
cat > /etc/systemd/system/luxfast.slice <<'SLICE'
[Unit]
Description=Lux pull request checks and release control
[Slice]
CPUWeight=1000
IOWeight=1000
MemoryLow=1536M
SLICE
systemctl daemon-reload
""")
    for name, labels in RUNNERS.items():
        account = ACCOUNTS.get(name, "lux-validation")
        directory = "/home/lux-actions/runner" if name == "lux-mini-control" else f"/home/{account}/{name}"
        guest(f"""
id {account} >/dev/null 2>&1 || useradd -K SUB_UID_MAX=2147483647 -K SUB_GID_MAX=2147483647 --create-home --shell /bin/bash {account}
loginctl enable-linger {account}
usermod -aG {STORE_GROUP} {account}
cat > /etc/sudoers.d/{account} <<'SUDOERS'
{account} ALL=(root) NOPASSWD: /usr/sbin/sysctl -w kernel.apparmor_restrict_unprivileged_userns=0
SUDOERS
chmod 440 /etc/sudoers.d/{account}
visudo -cf /etc/sudoers.d/{account}
""")
        configure_runner(name, labels, account, directory)
        registered = github(f"repos/{REPOSITORY}/actions/runners")["runners"]
        runner = next(item for item in registered if item["name"] == name)
        subprocess.run(["gh", "api", "-X", "PUT",
                        f"repos/{REPOSITORY}/actions/runners/{runner['id']}/labels", "--input", "-"],
                       input=json.dumps({"labels": labels}), text=True, check=True,
                       stdout=subprocess.DEVNULL)
        print(f"Configured {name}: {', '.join(labels)}")
    guest("rm /var/cache/lux-actions/runner.tar.gz")
    compress_swap()
    install_build_runner()
    configure_autostart()


def configure_runner(name, labels, account, directory):
    service = f"actions.runner.{REPOSITORY.replace('/', '-')}.{name}.service"

    def as_runner(script):
        return guest(f"runuser -u {account} -- /bin/bash -se <<'RUNNER'\n{script}\nRUNNER\n")

    # A partial registration needs operator attention before requesting a token.
    configured = as_runner(f"""
if test -f {directory}/.runner; then
    test ! -L {directory}
    test -O {directory}
    echo configured
else
    mkdir -m 700 {directory}
fi
""").strip()
    if not configured:
        guest(f"runuser -u {account} -- tar -xzf - -C {directory} < /var/cache/lux-actions/runner.tar.gz")
        token = github(f"repos/{REPOSITORY}/actions/runners/registration-token", "-X", "POST")["token"]
        as_runner(f"""
cd {directory}
./config.sh --unattended --url https://github.com/{REPOSITORY} --token {shlex.quote(token)} --name {name} --labels {','.join(labels)} --work _work </dev/null
""")
    identity = json.loads(as_runner(f"cd {directory} && cat .runner").lstrip("\ufeff"))
    if identity["agentName"] != name or identity["gitHubUrl"] != f"https://github.com/{REPOSITORY}":
        raise RuntimeError("The runner directory belongs to another registration.")
    as_runner(f"""
cd {directory}
install -C -T -m 755 bin/runsvc.sh runsvc.sh
if ! test -e .service; then
    (set -C; printf '%s\\n' {service} > .service)
fi
sed -i '/^NODE_OPTIONS=/d' .env
printf '%s\\n' 'NODE_OPTIONS=--max-old-space-size=1536' >> .env
""")
    # Install the unit from the pool definition, including on repeat setup.
    guest(f"""
unit=$(mktemp /etc/systemd/system/.lux-runner.XXXXXX)
trap 'rm -f "$unit"' EXIT
cat > "$unit" <<'UNIT'
[Unit]
Description=GitHub Actions Runner ({name})
After=network-online.target
[Service]
User={account}
WorkingDirectory={directory}
ExecStart={directory}/runsvc.sh
KillMode=process
KillSignal=SIGTERM
TimeoutStopSec=5min
[Install]
WantedBy=multi-user.target
UNIT
chmod 644 "$unit"
mv -fT "$unit" /etc/systemd/system/{service}
systemctl enable --now {service}
systemctl is-active --quiet {service}
# A runner started before it joined the store group cannot write artifacts.
pid=$(systemctl show -p MainPID --value {service})
gid=$(getent group {STORE_GROUP} | cut -d: -f3)
grep '^Groups:' /proc/$pid/status | grep -qw "$gid" || systemctl restart {service}
""")
    if name in FAST:
        use_fast_lane(name, directory, service)


def use_fast_lane(name, directory, service):
    """Move one runner into the fast lane. A running job is never interrupted."""
    print(guest(f"""
service={service}
install -d "/etc/systemd/system/$service.d"
printf '[Service]\\nSlice=luxfast.slice\\n' > "/etc/systemd/system/$service.d/lane.conf"
systemctl daemon-reload
if test "$(systemctl show -p ControlGroup --value "$service")" = "/luxfast.slice/$service"; then
  echo "{name} is in the fast lane"
elif pgrep -f "^{directory}/bin/Runner.Worker" >/dev/null; then
  echo "{name} is busy; run setup again to move it to the fast lane"
else
  systemctl restart "$service"
  echo "Moved {name} to the fast lane"
fi
""").strip())


def configure_autostart():
    """Use Lima's login service with the existing Mac mini memory guard."""
    guard = Path.home() / ".local/share/l9-host-memory/host_memory.py"
    assert guard.is_file(), "The Mac mini memory guard must be installed first."
    subprocess.run(["limactl", "autostart", "enable", "--condition", "login", VM], check=True)
    path = Path.home() / f"Library/LaunchAgents/io.lima-vm.autostart.{VM}.plist"
    config = plistlib.loads(path.read_bytes())
    config["ProgramArguments"] = ["/opt/homebrew/bin/python3", str(guard), "--runtime", *config["ProgramArguments"]]
    path.write_bytes(plistlib.dumps(config))


def install_build_runner():
    """Run amd64 builds with Rosetta in a dedicated rootless Podman account."""
    mounted = f"podman inspect lux-build-runner --format '{{{{range .Mounts}}}}{{{{.Destination}}}} {{{{end}}}}' | grep -qw {STORE}"
    existing = guest(f"systemctl is-active --quiet lux-build-runner.service && uid=$(id -u lux-build) && runuser -u lux-build -- env XDG_RUNTIME_DIR=/run/user/$uid podman exec lux-build-runner test -f /opt/actions-runner/.runner && runuser -u lux-build -- env XDG_RUNTIME_DIR=/run/user/$uid {mounted} && echo configured || true").strip()
    if existing:
        guest("systemctl is-active lux-build-runner.service")
        print("Kept the existing lux-mini-build runner; active jobs were not interrupted")
        return
    containerfile = Path(__file__).resolve().parent.parent / ".github/mini-ci.Containerfile"
    guest(f"""
id lux-build >/dev/null 2>&1 || useradd -K SUB_UID_MAX=2147483647 -K SUB_GID_MAX=2147483647 --create-home --shell /bin/bash lux-build
loginctl enable-linger lux-build
usermod -aG {STORE_GROUP} lux-build
install -d -o lux-build -g lux-build -m 700 /home/lux-build/work /home/lux-build/bun /home/lux-build/cache /home/lux-build/image
printf '%s' {shlex.quote(containerfile.read_text())} > /home/lux-build/image/Containerfile
chown lux-build:lux-build /home/lux-build/image/Containerfile
uid=$(id -u lux-build)
systemctl start user@$uid.service
runuser -u lux-build -- env XDG_RUNTIME_DIR=/run/user/$uid DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/$uid/bus systemctl --user enable --now podman.socket
runuser -u lux-build -- env XDG_RUNTIME_DIR=/run/user/$uid podman build --platform linux/amd64 -f /home/lux-build/image/Containerfile -t localhost/lux-actions-amd64:2.338.2 /home/lux-build/image
if runuser -u lux-build -- env XDG_RUNTIME_DIR=/run/user/$uid podman container exists lux-build-runner && ! {{ runuser -u lux-build -- env XDG_RUNTIME_DIR=/run/user/$uid podman exec lux-build-runner test -f /opt/actions-runner/.runner && runuser -u lux-build -- env XDG_RUNTIME_DIR=/run/user/$uid {mounted}; }}; then
  runuser -u lux-build -- env XDG_RUNTIME_DIR=/run/user/$uid podman rm --force lux-build-runner
fi
if ! runuser -u lux-build -- env XDG_RUNTIME_DIR=/run/user/$uid podman container exists lux-build-runner; then
  runuser -u lux-build -- env XDG_RUNTIME_DIR=/run/user/$uid podman create --name lux-build-runner --platform linux/amd64 --memory=3g --cpus=4 --pids-limit=4096 \\
    -v /home/lux-build/work:/home/lux-build/work \\
    -v /home/lux-build/bun:/root/.bun \\
    -v /home/lux-build/cache:/root/.cache \\
    -v /run/user/$uid/podman/podman.sock:/run/podman/podman.sock \\
    -v {STORE}:{STORE} --runtime crun --group-add keep-groups \\
    localhost/lux-actions-amd64:2.338.2
fi
runuser -u lux-build -- env XDG_RUNTIME_DIR=/run/user/$uid podman start lux-build-runner
""")
    configured = guest("uid=$(id -u lux-build); runuser -u lux-build -- env XDG_RUNTIME_DIR=/run/user/$uid podman exec lux-build-runner sh -c 'test ! -f .runner || echo configured'").strip()
    if not configured:
        token = github(f"repos/{REPOSITORY}/actions/runners/registration-token", "-X", "POST")["token"]
        guest(f"""
uid=$(id -u lux-build)
runuser -u lux-build -- env XDG_RUNTIME_DIR=/run/user/$uid podman exec lux-build-runner ./config.sh --unattended --url https://github.com/{REPOSITORY} --token {shlex.quote(token)} --name lux-mini-build --replace --labels lux-mini-bootstrap --work /home/lux-build/work
""")
    guest("""
uid=$(id -u lux-build)
runuser -u lux-build -- env XDG_RUNTIME_DIR=/run/user/$uid podman stop --time 30 lux-build-runner
touch /home/lux-build/ready
chown lux-build:lux-build /home/lux-build/ready
runuser -u lux-build -- env XDG_RUNTIME_DIR=/run/user/$uid podman cp /home/lux-build/ready lux-build-runner:/opt/actions-runner/.ready
rm /home/lux-build/ready
cat > /etc/systemd/system/lux-build-runner.service <<EOF
[Unit]
Description=Lux amd64 GitHub Actions runner in rootless Podman
After=network-online.target user@$uid.service
Wants=network-online.target user@$uid.service
[Service]
User=lux-build
Environment=XDG_RUNTIME_DIR=/run/user/$uid
ExecStart=/usr/bin/podman start --attach lux-build-runner
ExecStop=/usr/bin/podman stop --time 30 lux-build-runner
Restart=always
RestartSec=10
TimeoutStopSec=60
[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable --now lux-build-runner.service
""")
    runner = next(item for item in github(f"repos/{REPOSITORY}/actions/runners")["runners"] if item["name"] == "lux-mini-build")
    subprocess.run(["gh", "api", "-X", "PUT", f"repos/{REPOSITORY}/actions/runners/{runner['id']}/labels", "--input", "-"], input=json.dumps({"labels": ["lux-mini-amd64"]}), text=True, check=True, stdout=subprocess.DEVNULL)
    print("Configured lux-mini-build: linux/amd64 in rootless Podman")


if __name__ == "__main__":
    # "swap" applies only the swap setting and leaves the runners alone.
    compress_swap() if sys.argv[1:] == ["swap"] else main()
