#!/usr/bin/env python3
"""Install Lux's bounded GitHub Actions runner pool in the existing l9-ci VM."""
import json
import shlex
import subprocess

REPOSITORY = "gholtzap/lux"
VM = "l9-ci"
RUNNERS = {
    "lux-mini-control": ["lux-mini-control"],
    "lux-mini-ci-1": ["lux-mini-arm64"],
    "lux-mini-ci-2": ["lux-mini-arm64"],
}


def github(path, *arguments):
    return json.loads(subprocess.check_output(["gh", "api", path, *arguments]))


def guest(script):
    result = subprocess.run(
        ["limactl", "shell", VM, "--", "sudo", "bash", "-se"],
        input=script, text=True, capture_output=True, timeout=600,
    )
    if result.returncode:
        raise RuntimeError(result.stderr[-2000:])
    return result.stdout


def main():
    # Never create a VM, enlarge a disk, or start an unrelated stopped VM.
    instances = subprocess.check_output(["limactl", "list", "--json"], text=True)
    assert any(json.loads(line).get("name") == VM and
               json.loads(line).get("status") == "Running"
               for line in instances.splitlines() if line.strip()), "Start the existing l9-ci VM first."
    downloads = github(f"repos/{REPOSITORY}/actions/runners/downloads")
    archive = next(item for item in downloads if item["os"] == "linux" and item["architecture"] == "arm64")
    guest(f"""
test "$(uname -m)" = aarch64
test "$(df -Pk / | awk 'NR == 2 {{print $4}}')" -gt 3145728
install -d -m 700 /var/cache/lux-actions
cd /var/cache/lux-actions
curl -fsSL {shlex.quote(archive['download_url'])} -o runner.tar.gz
printf '%s\\n' {shlex.quote(archive['sha256_checksum'] + '  runner.tar.gz')} | sha256sum -c -
""")
    for name, labels in RUNNERS.items():
        account = "lux-actions" if name == "lux-mini-control" else "lux-validation"
        # Keep existing registrations while separating validation from release credentials.
        directory = "/home/lux-actions/runner" if name == "lux-mini-control" else f"/home/{account}/{name}"
        guest(f"""
id {account} >/dev/null 2>&1 || useradd -K SUB_UID_MAX=2147483647 -K SUB_GID_MAX=2147483647 --create-home --shell /bin/bash {account}
loginctl enable-linger {account}
if [ {account} = lux-validation ] && [ -d /home/lux-actions/{name} ] && [ ! -d {directory} ]; then
  cd /home/lux-actions/{name}
  ./svc.sh stop
  ./svc.sh uninstall
  cd /
  mv /home/lux-actions/{name} {directory}
  chown -R {account}:{account} {directory}
  cd {directory}
  ./svc.sh install {account}
fi
cat > /etc/sudoers.d/{account} <<'SUDOERS'
{account} ALL=(root) NOPASSWD: /usr/bin/apt-get, /usr/bin/sysctl -w kernel.apparmor_restrict_unprivileged_userns=0
SUDOERS
chmod 440 /etc/sudoers.d/{account}
visudo -cf /etc/sudoers.d/{account}
test ! -d {directory} || if [ "$(stat -c %U {directory})" != {account} ]; then
  cd {directory}
  ./svc.sh stop
  ./svc.sh uninstall
  chown -R {account}:{account} {directory}
  ./svc.sh install {account}
fi
""")
        configured = guest(f"test -f {directory}/.runner && echo configured || true").strip()
        if not configured:
            token = github(f"repos/{REPOSITORY}/actions/runners/registration-token", "-X", "POST")["token"]
            guest(f"""
install -d -o {account} -g {account} -m 700 {directory}
tar -xzf /var/cache/lux-actions/runner.tar.gz -C {directory}
chown -R {account}:{account} {directory}
cd {directory}
sudo -u {account} ./config.sh --unattended --url https://github.com/{REPOSITORY} --token {shlex.quote(token)} --name {name} --labels {','.join(labels)} --work _work
./svc.sh install {account}
""")
        guest(f"""
cd {directory}
sed -i '/^NODE_OPTIONS=/d' .env
printf '%s\\n' 'NODE_OPTIONS=--max-old-space-size=1536' >> .env
./svc.sh start
""")
        registered = github(f"repos/{REPOSITORY}/actions/runners")["runners"]
        runner = next(item for item in registered if item["name"] == name)
        subprocess.run(["gh", "api", "-X", "PUT",
                        f"repos/{REPOSITORY}/actions/runners/{runner['id']}/labels", "--input", "-"],
                       input=json.dumps({"labels": labels}), text=True, check=True,
                       stdout=subprocess.DEVNULL)
        print(f"Configured {name}: {', '.join(labels)}")
    guest("rm /var/cache/lux-actions/runner.tar.gz")


if __name__ == "__main__":
    main()
