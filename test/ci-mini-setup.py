"""Run the guest shell against local files and a recording service manager."""
import json
import runpy
import shutil
import subprocess
import tarfile
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

configure = runpy.run_path("scripts/ci-mini-setup.py")["configure_runner"]
NAME = "lux-mini-feedback"
SERVICE = f"actions.runner.luxagent-dev-lux.{NAME}.service"
IDENTITY = {"agentName": NAME, "gitHubUrl": "https://github.com/luxagent-dev/lux"}

SHELL = """
runuser() {
    test "$1 $2 $3" = "-u lux-validation --" || exit 1
    shift 3
    (export RUNNER_ACCOUNT=lux-validation; "$@")
}
cd() { test "$RUNNER_ACCOUNT" = lux-validation || exit 1; builtin cd "$@"; }
export -f cd
tar() { test "$RUNNER_ACCOUNT" = lux-validation || exit 1; command tar "$@"; }
systemctl() {
    test -z "$RUNNER_ACCOUNT" || exit 1
    echo "$*" >> calls
    if test "$1" = enable; then test -x runner/runsvc.sh || exit 1; fi
    if test "$2" = "-p" && test "$3" = MainPID; then echo 42; fi
}
getent() { echo 'lux-ci:x:123:'; }
pgrep() { test -f busy; }
"""


class RunnerSetup(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.runner = self.root / "runner"
        self.unit = self.root / SERVICE
        self.calls = self.root / "calls"
        self.github = Mock(return_value={"token": "fixture"})
        mocks = patch.dict(configure.__globals__, guest=self.guest, github=self.github)
        mocks.start()
        self.addCleanup(mocks.stop)
        # Only expose the file tools used by the guest. No real service commands.
        tools = self.root / "tools"
        tools.mkdir()
        for tool in "cat chmod cut grep gzip install mkdir mktemp mv rm sed tar".split():
            (tools / tool).symlink_to(shutil.which(tool))
        (self.root / "status").write_text("Groups: 123\n")

    def guest(self, script):
        script = script.replace("/etc/systemd/system", str(self.root))
        script = script.replace("/var/cache/lux-actions", str(self.root))
        script = script.replace("/proc/$pid/status", "status")
        return subprocess.check_output(
            ["/bin/bash", "-e", "-c", SHELL + script], cwd=self.root,
            env={"PATH": str(self.root / "tools")}, text=True,
        )

    def setup_runner(self):
        configure(NAME, [NAME], "lux-validation", str(self.runner))

    def test_install_and_repeat(self):
        config = self.root / "config.sh"
        config.write_text(f"""#!/bin/bash -e
test "$RUNNER_ACCOUNT" = lux-validation
echo '{json.dumps(IDENTITY)}' > .runner
echo NODE_OPTIONS=old > .env
""")
        config.chmod(0o755)
        with tarfile.open(self.root / "runner.tar.gz", "w:gz") as archive:
            archive.add(config, "config.sh")
            archive.add(config, "bin/runsvc.sh")
        self.setup_runner()
        self.assertEqual((self.runner / ".service").read_text().strip(), SERVICE)
        self.assertTrue((self.runner / "runsvc.sh").stat().st_mode & 0o100)
        self.assertIn(f"restart {SERVICE}", self.calls.read_text().splitlines())

        (self.runner / ".service").write_text("other.service\n")
        (self.root / "busy").touch()
        self.calls.write_text("")
        previous = self.root / "previous"
        previous.write_text("old unit")
        self.assertFalse(self.unit.is_symlink())
        self.unit.unlink()
        self.unit.symlink_to(previous)
        self.setup_runner()
        self.github.assert_called_once()
        self.assertFalse(self.unit.is_symlink())
        self.assertEqual(previous.read_text(), "old unit")
        self.assertEqual(self.calls.read_text().splitlines(), [
            f"enable --now {SERVICE}", f"is-active --quiet {SERVICE}",
            f"show -p MainPID --value {SERVICE}", "daemon-reload",
            f"show -p ControlGroup --value {SERVICE}",
        ])
        self.assertIn("User=lux-validation\n", self.unit.read_text())
        self.assertIn(f"ExecStart={self.runner}/runsvc.sh\n", self.unit.read_text())
        self.assertEqual((self.runner / ".env").read_text(), "NODE_OPTIONS=--max-old-space-size=1536\n")
        self.assertTrue((self.root / f"{SERVICE}.d/lane.conf").is_file())

        (self.root / "status").write_text("Groups: 456\n")
        self.setup_runner()
        self.assertEqual(self.calls.read_text().splitlines().count(f"restart {SERVICE}"), 1)

    def test_resume_after_registration(self):
        (self.runner / "bin").mkdir(parents=True)
        (self.runner / ".runner").write_text(json.dumps(IDENTITY))
        (self.runner / ".env").touch()
        source = self.runner / "bin/runsvc.sh"
        source.write_text("#!/bin/bash\nexit 0\n")
        self.setup_runner()
        self.github.assert_not_called()
        self.assertEqual((self.runner / "runsvc.sh").read_bytes(), source.read_bytes())
        self.assertEqual((self.runner / ".service").read_text().strip(), SERVICE)
        self.assertIn(f"enable --now {SERVICE}", self.calls.read_text().splitlines())

    def test_incomplete_or_mismatched_registration(self):
        self.runner.mkdir()
        with self.assertRaises(subprocess.CalledProcessError) as failure:
            self.setup_runner()
        self.assertEqual(failure.exception.returncode, 1)
        (self.runner / ".runner").write_text('{"agentName":"another"}')
        with self.assertRaisesRegex(RuntimeError, "another registration"):
            self.setup_runner()
        (self.runner / ".runner").write_text(json.dumps(IDENTITY))
        (self.runner / ".env").touch()
        with self.assertRaises(subprocess.CalledProcessError):
            self.setup_runner()
        self.github.assert_not_called()
        self.assertFalse(self.unit.exists())
        self.assertFalse(self.calls.exists())


if __name__ == "__main__":
    unittest.main()
