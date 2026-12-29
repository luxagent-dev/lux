#!/usr/bin/env bash
# Lux and L9 CI share one virtual machine. Each L9 job holds the machine's build
# slot while it runs; Lux jobs did not, so a release could run beside a long L9
# job and both ran out of memory. This takes the slot before Lux's heavy jobs
# start, then keeps it in the background while Lux jobs run on the machine.
#
# Failure cases: the machine has no slot (go ahead); another job holds it past
# the wait limit (fail clearly); the job's process cleanup kills the keeper (it
# leaves the job's process group and tracking id); the keeper runs before the
# next Lux job starts (start-up grace); Lux work never ends (hard limit); the
# keeper keeps the step's output open (its output goes nowhere); the keeper
# matches itself as work (the pattern comes from the environment only); the Mac
# is critically short of memory, where tests miss their time limits (keep the
# slot and wait, for a limited time); the Mac's report is missing or old (go ahead).
set -euo pipefail

lock=${LUX_CI_MACHINE_LOCK:-/var/tmp/mini-ci-build.lock}
wait_seconds=${LUX_CI_MACHINE_WAIT_SECONDS:-6600}
# The Mac writes "hold" here while it is critically short of memory. Other
# projects' jobs on this machine wait on the same report with the same limits.
line=${LUX_CI_MACHINE_LINE:-/run/mini-ci/line}
line_max_age=120
memory_seconds=${LUX_CI_MACHINE_MEMORY_SECONDS:-900}
export LUX_CI_MACHINE_USERS=${LUX_CI_MACHINE_USERS:-lux-integration,lux-app-build}
export LUX_CI_MACHINE_WORK=${LUX_CI_MACHINE_WORK:-Runner.Worker}
export LUX_CI_MACHINE_GRACE_SECONDS=${LUX_CI_MACHINE_GRACE_SECONDS:-120}
export LUX_CI_MACHINE_HOLD_SECONDS=${LUX_CI_MACHINE_HOLD_SECONDS:-1800}

admitted() {
  local now
  now=$(date -u +%Y-%m-%dT%H:%M:%S.%3NZ)
  echo "Lux has the shared CI machine at $now."
  if [[ -n "${GITHUB_OUTPUT:-}" ]]; then echo "admitted_at=$now" >>"$GITHUB_OUTPUT"; fi
}

held() {
  local at
  at=$(stat -c %Y "$line" 2>/dev/null) || return 1
  (($(date +%s) - at <= line_max_age)) && grep -qx hold "$line"
}

# The whole wait stays inside wait_seconds, so the job's own limit is never reached.
wait_for_memory() {
  held || return 0
  local since=$SECONDS
  echo "The Mac is critically short of memory. Lux waits for it to recover."
  while held && ((SECONDS - since < memory_seconds && SECONDS < wait_seconds)); do sleep 2; done
  if held; then
    echo "Still short of memory after $((SECONDS - since)) seconds. Lux starts anyway."
  else
    echo "Memory has recovered."
  fi
}

if [[ ! -w "$lock" ]]; then
  echo "This machine has no shared build slot."
  admitted
  exit 0
fi

exec 9<>"$lock"
echo "Waiting for other CI jobs on this machine to finish."
if ! flock -x -w "$wait_seconds" 9; then
  echo "::error::The shared CI machine was still busy after $wait_seconds seconds. Retry the release when it is free." >&2
  exit 1
fi
wait_for_memory
admitted

# The keeper inherits descriptor 9 and so the lock.
RUNNER_TRACKING_ID='' setsid bash -c '
  sleep "$LUX_CI_MACHINE_GRACE_SECONDS"
  while (( SECONDS < LUX_CI_MACHINE_HOLD_SECONDS )); do
    pgrep -u "$LUX_CI_MACHINE_USERS" -f "$LUX_CI_MACHINE_WORK" >/dev/null || exit 0
    sleep 2
  done
' </dev/null >/dev/null 2>&1 &
