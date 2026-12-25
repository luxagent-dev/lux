#!/usr/bin/env python3
"""Install Lux's bounded GitHub Actions runner pool in the existing l9-ci VM.

Before upgrading, drain the queue and uninstall the old runner services and
privileged repository registrations. Stop the amd64 runner before replacing
its container. Quarantine the legacy store; rerun pending integrations rather
than importing their artifacts.

Create the lux-trusted organization runner group with access only to this
repository. Allow only the workflows in TRUSTED_WORKFLOWS on refs/heads/main
and individually approved, protected diagnostic refs. Run the self-hosted
runner check and confirm PR feedback cannot access this group or the trusted
store before resuming releases.
"""
import json
import plistlib
import re
import shlex
import shutil
import subprocess
import sys
from pathlib import Path

ORGANIZATION = "luxagent-dev"
REPOSITORY = f"{ORGANIZATION}/lux"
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
    "lux-mini-feedback": "lux-validation",
    "lux-mini-app-build": "lux-app-build",
}
# Pull request checks and release control are short, and someone is waiting for
# them. They come before release tests when the machine is busy.
FAST = ["lux-mini-feedback", "lux-mini-control"]
# CI artifacts stay on this machine instead of GitHub's monthly artifact quota.
# Never seed these stores with artifacts from the legacy group-writable root.
STORE = "/srv/lux-ci-trusted-store"
STORE_GROUP = "lux-ci-trusted"
FEEDBACK_STORE = "/srv/lux-ci-feedback-store"
FEEDBACK_GROUP = "lux-ci-feedback"
TRUSTED_RUNNER_GROUP = "lux-trusted"
TRUSTED_WORKFLOWS = {
    "access-verification", "check", "ci-cache", "ci-host-check",
    "ci-runner-check", "database-backup", "queue", "queue-integration",
    "queue-recovery", "queue-release", "queue-secrets", "scheduled-release",
}


def github(path, *arguments):
    return json.loads(subprocess.check_output(["gh", "api", path, *arguments]))


def trusted_runner_group():
    """Require GitHub to enforce the workflow boundary before starting runners."""
    path = f"orgs/{ORGANIZATION}/actions/runner-groups"
    groups = github(f"{path}?per_page=100")["runner_groups"]
    group = next((item for item in groups if item["name"] == TRUSTED_RUNNER_GROUP), None)
    if group is None:
        raise RuntimeError(f"Configure the {TRUSTED_RUNNER_GROUP} organization runner group first.")
    group = github(f"{path}/{group['id']}")
    if not group["restricted_to_workflows"] or group["visibility"] != "selected":
        raise RuntimeError("Restrict the trusted runner group to selected workflows and repositories.")
    repositories = github(f"{path}/{group['id']}/repositories?per_page=100")
    if repositories["total_count"] != 1 or repositories["repositories"][0]["full_name"] != REPOSITORY:
        raise RuntimeError(f"Restrict the trusted runner group to {REPOSITORY}.")
    workflow_prefix = f"{REPOSITORY}/.github/workflows/"
    required = {f"{workflow_prefix}{name}.yml@refs/heads/main" for name in TRUSTED_WORKFLOWS}
    selected = set(group["selected_workflows"])
    diagnostic = re.escape(f"{workflow_prefix}queue-integration.yml@refs/heads/ci/diagnostic/") + "[a-z0-9-]+"
    if not required <= selected or not all(re.fullmatch(diagnostic, entry) for entry in selected - required):
        raise RuntimeError("Restrict trusted runners to the documented workflow refs.")
    return f"{path}/{group['id']}/runners"


def require_runner(path, name):
    runners = github(f"{path}?per_page=100")["runners"]
    return next((runner for runner in runners if runner["name"] == name), None)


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
    trusted_runners = trusted_runner_group()
    trusted_ids = {runner["id"] for runner in github(f"{trusted_runners}?per_page=100")["runners"]}
    privileged_names = (set(RUNNERS) - {"lux-mini-feedback"}) | {"lux-mini-build"}
    repository_runners = github(f"repos/{REPOSITORY}/actions/runners?per_page=100")["runners"]
    if any(runner["name"] in privileged_names and runner["id"] not in trusted_ids
           for runner in repository_runners):
        raise RuntimeError("Remove legacy privileged runner registrations before provisioning.")
    downloads = github(f"repos/{REPOSITORY}/actions/runners/downloads")
    archive = next(item for item in downloads if item["os"] == "linux" and item["architecture"] == "arm64")
    guest(f"""
if systemctl list-unit-files --no-legend 'actions.runner.luxagent-dev-lux.lux-mini-*.service' | grep -q .; then
  echo "Uninstall the old Lux runner services before provisioning separated stores." >&2
  exit 1
fi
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
getent group {FEEDBACK_GROUP} >/dev/null || groupadd --system {FEEDBACK_GROUP}
test ! -L {STORE} && test ! -L {FEEDBACK_STORE} || exit 1
install -d -o root -g {STORE_GROUP} -m 2770 {STORE}
install -d -o root -g {FEEDBACK_GROUP} -m 2770 {FEEDBACK_STORE}
if id lux-validation >/dev/null 2>&1; then
  if id -Gn lux-validation | grep -qw {STORE_GROUP}; then exit 1; fi
fi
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
        feedback = name == "lux-mini-feedback"
        account = ACCOUNTS.get(name, "lux-integration")
        store, group = (FEEDBACK_STORE, FEEDBACK_GROUP) if feedback else (STORE, STORE_GROUP)
        registration = f"repos/{REPOSITORY}" if feedback else f"orgs/{ORGANIZATION}"
        runners = f"{registration}/actions/runners" if feedback else trusted_runners
        url = f"https://github.com/{REPOSITORY if feedback else ORGANIZATION}"
        group_arg = "" if feedback else f"--runnergroup {TRUSTED_RUNNER_GROUP}"
        directory = f"/home/{account}/{name}"
        service = f"lux-ci-{name}.service"
        guest(f"""
id {account} >/dev/null 2>&1 || useradd -K SUB_UID_MAX=2147483647 -K SUB_GID_MAX=2147483647 --create-home --shell /bin/bash {account}
loginctl enable-linger {account}
usermod -aG {group} {account}
cat > /etc/sudoers.d/{account} <<'SUDOERS'
{account} ALL=(root) NOPASSWD: /usr/sbin/sysctl -w kernel.apparmor_restrict_unprivileged_userns=0
SUDOERS
chmod 440 /etc/sudoers.d/{account}
visudo -cf /etc/sudoers.d/{account}
test ! -d {directory} || test "$(stat -c %U {directory})" = {account}
""")
        configured = guest(f"test -f {directory}/.runner && echo configured || true").strip()
        if not configured:
            token = github(f"{registration}/actions/runners/registration-token", "-X", "POST")["token"]
            guest(f"""
install -d -o {account} -g {account} -m 700 {directory}
sudo -u {account} tar -xzf - -C {directory} < /var/cache/lux-actions/runner.tar.gz
cd {directory}
sudo -u {account} ./config.sh --unattended --url {url} {group_arg} --token {shlex.quote(token)} --name {name} --labels lux-mini-bootstrap --work _work
""")
        identity = json.loads(guest(f"sudo -u {account} cat {directory}/.runner").lstrip("\ufeff"))
        assert identity["agentName"] == name and identity["gitHubUrl"] == url, "The runner directory belongs to another registration."
        runner = require_runner(runners, name)
        assert runner is not None and runner["id"] == identity["agentId"], f"{name} is not registered in its required runner scope."
        guest(f"""
cd {directory}
if ! sudo -u {account} grep -Fxq 'LUX_CI_STORE={store}' .env; then
  if systemctl is-active --quiet {service}; then systemctl stop {service}; fi
  sudo -u {account} sh -c 'sed -i "/^LUX_CI_STORE=/d" .env && echo "LUX_CI_STORE={store}" >> .env'
fi
cat > /etc/systemd/system/{service} <<'UNIT'
[Unit]
Description=Lux GitHub Actions runner {name}
After=network-online.target
[Service]
ExecStart={directory}/bin/runsvc.sh
User={account}
WorkingDirectory={directory}
Environment=NODE_OPTIONS=--max-old-space-size=1536
KillMode=process
KillSignal=SIGTERM
TimeoutStopSec=5min
{"Slice=luxfast.slice" if name in FAST else ""}
[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable --now {service}
pid=$(systemctl show -p MainPID --value {service})
gid=$(getent group {group} | cut -d: -f3)
grep '^Groups:' /proc/$pid/status | grep -qw "$gid" || systemctl restart {service}
""")
        subprocess.run(["gh", "api", "-X", "PUT",
                        f"{registration}/actions/runners/{runner['id']}/labels", "--input", "-"],
                       input=json.dumps({"labels": labels}), text=True, check=True,
                       stdout=subprocess.DEVNULL)
        print(f"Configured {name}: {', '.join(labels)}")
    guest("rm /var/cache/lux-actions/runner.tar.gz")
    compress_swap()
    install_build_runner(trusted_runners)
    configure_autostart()


def configure_autostart():
    """Use Lima's login service with the existing Mac mini memory guard."""
    guard = Path.home() / ".local/share/l9-host-memory/host_memory.py"
    assert guard.is_file(), "The Mac mini memory guard must be installed first."
    subprocess.run(["limactl", "autostart", "enable", "--condition", "login", VM], check=True)
    path = Path.home() / f"Library/LaunchAgents/io.lima-vm.autostart.{VM}.plist"
    config = plistlib.loads(path.read_bytes())
    config["ProgramArguments"] = ["/opt/homebrew/bin/python3", str(guard), "--runtime", *config["ProgramArguments"]]
    path.write_bytes(plistlib.dumps(config))


def install_build_runner(trusted_runners):
    """Run amd64 builds with Rosetta in a dedicated rootless Podman account."""
    mounted = f"podman inspect lux-build-runner --format '{{{{range .Mounts}}}}{{{{.Destination}}}} {{{{end}}}}' | grep -qw {STORE}"
    existing = guest(f"systemctl is-active --quiet lux-build-runner.service && uid=$(id -u lux-build) && runuser -u lux-build -- env XDG_RUNTIME_DIR=/run/user/$uid podman exec lux-build-runner test -f /opt/actions-runner/.runner && runuser -u lux-build -- env XDG_RUNTIME_DIR=/run/user/$uid {mounted} && echo configured || true").strip()
    if existing:
        assert require_runner(trusted_runners, "lux-mini-build"), "The build runner must belong to the trusted group."
        guest("systemctl is-active lux-build-runner.service")
        print("Kept the existing lux-mini-build runner; active jobs were not interrupted")
        return
    guest("if systemctl is-active --quiet lux-build-runner.service; then exit 1; fi")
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
    --env LUX_CI_STORE={STORE} -v {STORE}:{STORE} --runtime crun --group-add keep-groups \\
    localhost/lux-actions-amd64:2.338.2
fi
runuser -u lux-build -- env XDG_RUNTIME_DIR=/run/user/$uid podman start lux-build-runner
""")
    configured = guest("uid=$(id -u lux-build); runuser -u lux-build -- env XDG_RUNTIME_DIR=/run/user/$uid podman exec lux-build-runner sh -c 'test ! -f .runner || echo configured'").strip()
    if not configured:
        token = github(f"orgs/{ORGANIZATION}/actions/runners/registration-token", "-X", "POST")["token"]
        guest(f"""
uid=$(id -u lux-build)
runuser -u lux-build -- env XDG_RUNTIME_DIR=/run/user/$uid podman exec lux-build-runner ./config.sh --unattended --url https://github.com/{ORGANIZATION} --runnergroup {TRUSTED_RUNNER_GROUP} --token {shlex.quote(token)} --name lux-mini-build --replace --labels lux-mini-bootstrap --work /home/lux-build/work
""")
    runner = require_runner(trusted_runners, "lux-mini-build")
    assert runner is not None, "The build runner must belong to the trusted group."
    guest("""
uid=$(id -u lux-build)
runuser -u lux-build -- env XDG_RUNTIME_DIR=/run/user/$uid podman stop --time 30 lux-build-runner
runuser -u lux-build -- env XDG_RUNTIME_DIR=/run/user/$uid sh -ec '
  ready=$(mktemp)
  trap "rm -f $ready" EXIT
  podman cp "$ready" lux-build-runner:/opt/actions-runner/.ready
'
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
    subprocess.run(["gh", "api", "-X", "PUT", f"orgs/{ORGANIZATION}/actions/runners/{runner['id']}/labels", "--input", "-"], input=json.dumps({"labels": ["lux-mini-amd64"]}), text=True, check=True, stdout=subprocess.DEVNULL)
    print("Configured lux-mini-build: linux/amd64 in rootless Podman")


if __name__ == "__main__":
    # "swap" applies only the swap setting and leaves the runners alone.
    compress_swap() if sys.argv[1:] == ["swap"] else main()
