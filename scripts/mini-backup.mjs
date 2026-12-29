// The Mac mini is Lux's backup when GitHub fails or a billing error stops CI.
//
//   node scripts/mini-backup.mjs check <pr-number>
//     Runs the pull request CI commands from .github/workflows/check.yml on the
//     exact merge of the PR into its base, saves a receipt under
//     test-results/mini-ci/, and posts a "mini-ci" status on the PR head.
//   node scripts/mini-backup.mjs check --head <ref> --base <ref> [--remote mini]
//     The same without GitHub: refs come from the named remote; no status.
//   node scripts/mini-backup.mjs merge <pr-number>
//     Gavin's standing approval: when GitHub billing stops CI, merge without
//     GitHub CI. Merges only if every failing GitHub check was stopped by the
//     billing error, all others passed, and the Mac mini check passes on the
//     same head. Then comments on the PR that GitHub CI did not run.
//   node scripts/mini-backup.mjs sync [--repo <bare repo>] [--github <url>]
//     Brings the Mac mini Git backup and GitHub level. Branches GitHub moved
//     fast-forward here; branches pushed here while GitHub was down go to
//     GitHub; branches deleted on GitHub are deleted here; a branch changed on
//     both sides is reported and left alone. Nothing is ever force-pushed.
//
// The backup needs a local Podman engine and a trusted offline worker image.
// See .github/mini-check.Containerfile before using check or merge.
//
// Other machines reach the backup over Tailscale SSH:
//   git remote add mini gavinmini@gavinmini-1:git/gholtzap/lux.git
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { repository } from "../src/repository.ts";

const BACKUP = join(homedir(), "git/gholtzap/lux.git");
const GITHUB = `https://github.com/${repository}.git`;
const root = new URL("..", import.meta.url).pathname;

const git = (cwd, ...args) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
const tryGit = (cwd, ...args) => {
  try {
    return git(cwd, ...args);
  } catch {
    return undefined;
  }
};
const isAncestor = (repo, older, newer) =>
  spawnSync("git", ["merge-base", "--is-ancestor", older, newer], { cwd: repo })
    .status === 0;

function option(args, name, fallback) {
  const index = args.indexOf(name);
  return index === -1 ? fallback : args[index + 1];
}

function heads(repo, namespace) {
  const out = tryGit(
    repo,
    "for-each-ref",
    "--format=%(refname:lstrip=2) %(objectname)",
    namespace,
  );
  return new Map(
    (out ?? "")
      .split("\n")
      .filter(Boolean)
      .map((line) => line.split(" ")),
  );
}

export function sync(repo = BACKUP, github = GITHUB) {
  const result = {
    unreachable: false,
    fastForwarded: [],
    pushed: [],
    deleted: [],
    diverged: [],
  };
  if (!existsSync(repo)) {
    mkdirSync(dirname(repo), { recursive: true });
    git(dirname(repo), "init", "-q", "--bare", "-b", "main", repo);
  }
  // refs/github/* records what GitHub had at the last successful sync.
  const lastKnown = heads(repo, "refs/github/");
  const listed = tryGit(repo, "ls-remote", "--heads", github);
  if (listed === undefined) return { ...result, unreachable: true };
  const current = new Map(
    listed
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [sha, ref] = line.split("\t");
        return [ref.replace("refs/heads/", ""), sha];
      }),
  );
  git(
    repo,
    "fetch",
    "-q",
    "--no-tags",
    "--prune",
    github,
    "+refs/heads/*:refs/github/*",
  );
  const local = heads(repo, "refs/heads/");
  const push = (branch, sha) => {
    git(repo, "push", "-q", github, `${sha}:refs/heads/${branch}`);
    git(repo, "update-ref", `refs/github/${branch}`, sha);
    result.pushed.push(branch);
  };
  for (const branch of new Set([...current.keys(), ...local.keys()])) {
    const remote = current.get(branch);
    const mine = local.get(branch);
    if (remote === mine) continue;
    if (remote && (!mine || isAncestor(repo, mine, remote))) {
      git(repo, "update-ref", `refs/heads/${branch}`, remote);
      result.fastForwarded.push(branch);
    } else if (remote && isAncestor(repo, remote, mine)) push(branch, mine);
    else if (remote) result.diverged.push(branch);
    else if (lastKnown.get(branch) === mine) {
      // GitHub deleted it, usually after a merge, and nothing new landed here.
      git(repo, "update-ref", "-d", `refs/heads/${branch}`, mine);
      result.deleted.push(branch);
    } else push(branch, mine);
  }
  return result;
}

// The commands GitHub runs for a pull request, read from the workflow so the
// Mac mini cannot drift from CI.
export function ciCommands(workflow, baseSha) {
  const line = workflow.match(/run: .*bun run --parallel ([^\n]+)/);
  if (!line) throw new Error("check.yml has no parallel bun run step.");
  /** @type {Array<[string, string[]]>} */
  const commands = [];
  for (const name of line[1]
    .split(/\s+/)
    .filter((word) => word && !word.startsWith("-")))
    commands.push(["bun", ["run", name]]);
  if (workflow.includes("scripts/ci-feedback.mjs")) {
    // A check that skips the tests must never look like one that passed them.
    const feedback = workflow.match(
      /run: (bun|node) scripts\/ci-feedback\.mjs --base/,
    );
    if (!feedback)
      throw new Error("check.yml runs the affected tests in an unknown way.");
    if (!/^[a-f0-9]{40}$/.test(baseSha || ""))
      throw new Error("Affected feedback needs the exact merge base.");
    commands.push([
      feedback[1],
      ["scripts/ci-feedback.mjs", "--base", baseSha],
    ]);
  }
  if (workflow.includes("scripts/ci-pages.mjs")) {
    if (!/^[a-f0-9]{40}$/.test(baseSha || ""))
      throw new Error("Page checks need the exact merge base.");
    commands.push(["node", ["scripts/ci-pages.mjs", "--base", baseSha]]);
  }
  return commands;
}

const workerImage = "localhost/lux-mini-check:offline";
const workerUser = "10001:10001";
const workspace = "/worker/checkout";
const exactSha = /^[a-f0-9]{40}$/;
const workerEnv = [
  "PATH=/usr/local/bin:/usr/bin:/bin",
  "HOME=/worker/home",
  "TMPDIR=/tmp",
  "CI=true",
  "GIT_CONFIG_NOSYSTEM=1",
  "GIT_CONFIG_GLOBAL=/dev/null",
  "BUN_INSTALL_CACHE_DIR=/worker/cache",
  "PLAYWRIGHT_BROWSERS_PATH=/opt/playwright",
  "LUX_OFFLINE_BROWSER_TOOLS=1",
];

// Rootless runtimes bind standard devices and mask some proc files with null.
// Check both ends of each bind before sending the worker any Git objects.
function standardDevice(source, path) {
  if (path === `/dev${source}`)
    return /^\/(null|zero|full|random|urandom|tty)$/.test(source);
  return (
    source === "/null" &&
    /^\/proc\/(interrupts|kcore|keys|latency_stats|timer_list|timer_stats|sched_debug)$/.test(
      path,
    )
  );
}

function runChecks(receipt) {
  const { baseSha, head } = receipt;
  // The controller chooses what to run from the base's workflow.
  const commands = ciCommands(
    git(root, "show", `${baseSha}:.github/workflows/check.yml`),
    baseSha,
  );
  const dir = mkdtempSync(join(tmpdir(), "lux-mini-check-"));
  const container = `lux-mini-check-${randomUUID()}`;
  const podman = (args, stdin = "ignore") =>
    spawnSync("podman", args, {
      cwd: root,
      // Podman needs its local machine connection. Neither that connection
      // nor the rest of the controller environment is passed to the worker.
      env: {
        PATH: process.env.PATH,
        HOME: homedir(),
        XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
      },
      stdio: [stdin, "pipe", "pipe"],
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      timeout: 10 * 60 * 1000,
    });
  const requirePodman = (args, stdin) => {
    const result = podman(args, stdin);
    if (result.status !== 0)
      throw new Error((result.error?.message ?? result.stderr).trim());
    return result.stdout.trim();
  };
  const workerArgs = (directory, args, interactive = []) => [
    "exec",
    ...interactive,
    "--user",
    workerUser,
    "--workdir",
    directory,
    container,
    "/usr/bin/env",
    "-i",
    ...workerEnv,
    ...args,
  ];
  const exec = (directory, ...args) =>
    requirePodman(workerArgs(directory, args));
  const step = (command, args) => {
    const started = Date.now();
    const child = podman(workerArgs(workspace, [command, ...args]));
    receipt.steps.push({
      command: [command, ...args].join(" "),
      exitCode: child.status ?? 1,
      seconds: (Date.now() - started) / 1000,
      outputTail:
        `${child.stdout ?? ""}${child.stderr ?? ""}${child.error ?? ""}`.slice(
          -4000,
        ),
    });
    return child.status === 0;
  };

  let createAttempted = false;
  try {
    const image = requirePodman([
      "image",
      "inspect",
      "--format",
      "{{.Id}}",
      process.env.LUX_MINI_CHECK_IMAGE ?? workerImage,
    ]);
    if (!/^(?:sha256:)?[a-f0-9]{64}$/.test(image))
      throw new Error("The offline worker image has no local image ID.");

    createAttempted = true;
    requirePodman([
      "create",
      "--name",
      container,
      "--pull=never",
      `--user=${workerUser}`,
      "--network=none",
      "--userns=nomap",
      "--pid=private",
      "--ipc=private",
      "--image-volume=ignore",
      "--http-proxy=false",
      "--unsetenv-all",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      "--no-healthcheck",
      "--read-only",
      // Podman derives tmpfs ownership from --user with U.
      "--tmpfs=/worker:rw,exec,nosuid,nodev,notmpcopyup,mode=0700,U,size=8g",
      "--tmpfs=/tmp:rw,exec,nosuid,nodev,notmpcopyup,mode=1777,size=1g",
      "--pids-limit=512",
      "--log-driver=none",
      "--entrypoint=/usr/bin/sleep",
      image,
      "infinity",
    ]);
    const mounts = JSON.parse(
      requirePodman(["inspect", "--format", "{{json .Mounts}}", container]),
    );
    if (
      mounts?.some(
        ({ Type, Destination }) =>
          Type !== "tmpfs" || !["/worker", "/tmp"].includes(Destination),
      )
    )
      throw new Error("The backup worker has an unexpected filesystem mount.");

    requirePodman(["start", container]);
    // Podman's mounts.conf can add mounts when the container starts.
    const runtimeMounts = new Map();
    const generatedFiles = [
      "/etc/hosts",
      "/etc/hostname",
      "/etc/resolv.conf",
      "/run/.containerenv",
    ];
    for (const line of exec("/", "cat", "/proc/self/mountinfo").split("\n")) {
      const [details, filesystem] = line.split(" - ");
      const [, , , source, path] = details.split(" ");
      const type = filesystem?.split(" ")[0];
      runtimeMounts.set(path, type);
      if (
        path === "/" ||
        generatedFiles.includes(path) ||
        (type === "devtmpfs" && standardDevice(source, path)) ||
        (["/worker", "/tmp", "/var/tmp", "/run"].includes(path) &&
          type === "tmpfs") ||
        (/^\/(proc|sys|dev)(\/|$)/.test(path) &&
          [
            "proc",
            "sysfs",
            "tmpfs",
            "devpts",
            "mqueue",
            "cgroup",
            "cgroup2",
          ].includes(type))
      )
        continue;
      throw new Error("The backup worker has an unexpected runtime mount.");
    }
    if (
      runtimeMounts.get("/worker") !== "tmpfs" ||
      runtimeMounts.get("/tmp") !== "tmpfs"
    )
      throw new Error("The backup worker has no disposable filesystem.");
    exec("/worker", "mkdir", "home", "checkout");
    exec("/worker", "cp", "-R", "/opt/bun-cache", "cache");
    exec(workspace, "git", "-c", "init.templateDir=", "init", "-q");

    // Copy only objects reachable from the selected commits. No host Git
    // directory, checkout, credential file, or runtime socket is shared.
    const pack = openSync(join(dir, "commits.pack"), "wx+", 0o600);
    try {
      execFileSync(
        "git",
        ["--no-replace-objects", "pack-objects", "--stdout", "--revs"],
        {
          cwd: root,
          input: `${baseSha}\n${head}\n`,
          stdio: ["pipe", pack, "pipe"],
        },
      );
    } finally {
      closeSync(pack);
    }
    const input = openSync(join(dir, "commits.pack"), "r");
    try {
      requirePodman(
        workerArgs(workspace, ["git", "index-pack", "--stdin"], ["-i"]),
        input,
      );
    } finally {
      closeSync(input);
    }
    exec(workspace, "git", "checkout", "-q", "--detach", baseSha);
    if (
      !step("git", [
        "-c",
        "user.name=Lux Mac mini CI",
        "-c",
        "user.email=mini-ci@lux.invalid",
        "merge",
        "--no-ff",
        "--no-edit",
        head,
      ])
    )
      return;
    receipt.mergeSha = exec(workspace, "git", "rev-parse", "HEAD");
    const { packageManager } = JSON.parse(
      exec(workspace, "git", "show", "HEAD:package.json"),
    );
    const bunVersion = exec(workspace, "bun", "--version");
    if (
      !/^\d+\.\d+\.\d+$/.test(bunVersion) ||
      packageManager !== `bun@${bunVersion}`
    )
      throw new Error(
        "The offline worker image needs the Bun version named in package.json.",
      );

    if (!step("bun", ["install", "--frozen-lockfile", "--offline"])) return;
    for (const [command, args] of commands) step(command, args);
  } finally {
    if (createAttempted) {
      const cleanup = podman([
        "rm",
        "--force",
        "--volumes",
        "--ignore",
        container,
      ]);
      if (cleanup.status !== 0)
        receipt.steps.push({
          command: "remove isolated backup worker",
          exitCode: 1,
          outputTail: `Could not remove backup worker ${container}.`,
        });
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

// GitHub refuses a status description longer than 140 characters.
export function statusDescription(receipt) {
  const failed = receipt.steps.find((step) => step.exitCode !== 0);
  return (
    receipt.passed
      ? `Passed on ${receipt.host}: ${receipt.steps
          .map((step) => step.command)
          // The merge command alone would fill the text.
          .filter((command) => !command.startsWith("git "))
          .join(", ")}`
      : `Failed on ${receipt.host}: ${failed?.command ?? "no steps ran"}`
  ).slice(0, 140);
}

export function check(args) {
  const pr = /^\d+$/.test(args[0] ?? "") ? Number(args[0]) : undefined;
  const remote = option(args, "--remote", "origin");
  let head = option(args, "--head");
  let base = option(args, "--base");
  let slug;
  if (pr) {
    const view = JSON.parse(
      execFileSync(
        "gh",
        ["pr", "view", String(pr), "--json", "headRefOid,baseRefName,url"],
        { cwd: root, encoding: "utf8" },
      ),
    );
    head = view.headRefOid;
    base = view.baseRefName;
    slug = new URL(view.url).pathname.split("/").slice(1, 3).join("/");
    git(root, "fetch", "-q", remote, `refs/pull/${pr}/head`, base);
  } else {
    if (!head || !base)
      throw new Error("Give a PR number, or --head and --base.");
    git(root, "fetch", "-q", remote, head, base);
    head = git(root, "rev-parse", `${remote}/${head}`);
  }
  const baseSha = git(root, "rev-parse", `${remote}/${base}`);
  if (!exactSha.test(head) || !exactSha.test(baseSha))
    throw new Error("Backup checks require exact commit IDs.");
  const receipt = {
    host: hostname(),
    pr,
    head,
    base,
    baseSha,
    started: new Date().toISOString(),
    steps: [],
  };
  try {
    runChecks(receipt);
  } catch (error) {
    receipt.steps.push({
      command: "prepare isolated backup worker",
      exitCode: 1,
      outputTail: String(error.message).slice(-4000),
    });
  }
  receipt.finished = new Date().toISOString();
  receipt.passed =
    receipt.steps.length > 2 &&
    receipt.steps.every((step) => step.exitCode === 0);
  const output = join(root, "test-results/mini-ci");
  mkdirSync(output, { recursive: true });
  const file = join(output, `${head}.json`);
  writeFileSync(file, `${JSON.stringify(receipt, null, 2)}\n`);
  if (slug) {
    execFileSync(
      "gh",
      [
        "api",
        `repos/${slug}/statuses/${head}`,
        "-f",
        `state=${receipt.passed ? "success" : "failure"}`,
        "-f",
        "context=mini-ci",
        "-f",
        `description=${statusDescription(receipt)}`,
      ],
      { cwd: root, stdio: "ignore" },
    );
  }
  return { passed: receipt.passed, receipt: file };
}

// GitHub assigns a start time even when billing prevents runner assignment.
const BILLING =
  "The job was not started because recent account payments have failed or your spending limit needs to be increased.";
const PASSED = new Set(["SUCCESS", "SKIPPED", "NEUTRAL"]);

// GitHub CI may be bypassed only when billing stopped it, not when a check
// failed, is still running, or was cancelled.
export function billingBlock(checks) {
  const blocked = checks.filter(
    (check) =>
      check.status === "COMPLETED" &&
      check.conclusion === "FAILURE" &&
      check.job?.runner_id === 0 &&
      check.job.steps?.length === 0 &&
      check.annotations.some((message) => message.startsWith(BILLING)),
  );
  const other = checks.filter(
    (check) =>
      !blocked.includes(check) &&
      !(check.status === "COMPLETED" && PASSED.has(check.conclusion)),
  );
  return {
    allowed: blocked.length > 0 && other.length === 0,
    blocked: blocked.map((check) => check.name),
    other: other.map(
      (check) => `${check.name}: ${check.conclusion || check.status}`,
    ),
  };
}

function merge(pr) {
  const view = JSON.parse(
    execFileSync(
      "gh",
      [
        "pr",
        "view",
        String(pr),
        "--json",
        "headRefOid,baseRefName,url,statusCheckRollup",
      ],
      { cwd: root, encoding: "utf8" },
    ),
  );
  const slug = new URL(view.url).pathname.split("/").slice(1, 3).join("/");
  // Only GitHub Actions check runs; the Mac mini's own status is not one.
  const checks = view.statusCheckRollup
    .filter((check) => check.__typename === "CheckRun")
    .map((check) => {
      const id = check.detailsUrl?.match(/\/job\/(\d+)/)?.[1];
      const annotations = id
        ? JSON.parse(
            execFileSync(
              "gh",
              ["api", `repos/${slug}/check-runs/${id}/annotations`],
              { cwd: root, encoding: "utf8" },
            ),
          ).map((annotation) => annotation.message)
        : [];
      const job =
        id &&
        check.conclusion === "FAILURE" &&
        annotations.some((message) => message.startsWith(BILLING))
          ? JSON.parse(
              execFileSync("gh", ["api", `repos/${slug}/actions/jobs/${id}`], {
                cwd: root,
                encoding: "utf8",
              }),
            )
          : undefined;
      return { ...check, annotations, job };
    });
  const block = billingBlock(checks);
  if (!block.allowed)
    return {
      merged: false,
      reason: block.blocked.length
        ? `Other checks did not pass: ${block.other.join(", ")}.`
        : "GitHub CI is not blocked by billing; merge through GitHub.",
    };
  const result = check([String(pr)]);
  if (!result.passed)
    return {
      merged: false,
      reason: `The Mac mini check failed: ${result.receipt}`,
    };
  // A ruleset that requires the blocked checks has no bypass for admins, so
  // let repository admins bypass it for this one merge, then restore it.
  const api = (...apiArgs) =>
    JSON.parse(
      execFileSync("gh", ["api", ...apiArgs], { cwd: root, encoding: "utf8" }),
    );
  const setBypass = (id, actors) =>
    execFileSync(
      "gh",
      ["api", "-X", "PUT", `repos/${slug}/rulesets/${id}`, "--input", "-"],
      {
        cwd: root,
        input: JSON.stringify({ bypass_actors: actors }),
        stdio: ["pipe", "ignore", "inherit"],
      },
    );
  const rulesets = [
    ...new Set(
      api(`repos/${slug}/rules/branches/${view.baseRefName}`)
        .filter(
          (rule) =>
            rule.type === "required_status_checks" &&
            rule.parameters.required_status_checks.some((required) =>
              block.blocked.includes(required.context),
            ),
        )
        .map((rule) => rule.ruleset_id),
    ),
  ].map((id) => ({
    id,
    actors: api(`repos/${slug}/rulesets/${id}`).bypass_actors,
  }));
  const unrestored = [];
  try {
    for (const { id, actors } of rulesets)
      setBypass(id, [
        ...actors,
        {
          actor_id: 5,
          actor_type: "RepositoryRole",
          bypass_mode: "pull_request",
        },
      ]);
    execFileSync(
      "gh",
      [
        "pr",
        "merge",
        String(pr),
        "--admin",
        "--merge",
        "--match-head-commit",
        view.headRefOid,
      ],
      { cwd: root, stdio: "inherit" },
    );
  } finally {
    for (const { id, actors } of rulesets) {
      setBypass(id, actors);
      const restored = api(`repos/${slug}/rulesets/${id}`).bypass_actors;
      if (JSON.stringify(restored) !== JSON.stringify(actors)) {
        unrestored.push(id);
        console.error(
          `Ruleset ${id} was not restored. Expected bypass ${JSON.stringify(actors)}, found ${JSON.stringify(restored)}. Fix it in the repository settings now.`,
        );
        process.exitCode = 1;
      }
    }
  }
  if (unrestored.length)
    throw new Error(`Rulesets not restored: ${unrestored.join(", ")}.`);
  const receipt = JSON.parse(readFileSync(result.receipt, "utf8"));
  execFileSync(
    "gh",
    [
      "pr",
      "comment",
      String(pr),
      "--body",
      `Merged without GitHub CI: GitHub billing stopped ${block.blocked.join(", ")}. The Mac mini ran the same checks on the merge of ${view.headRefOid.slice(0, 12)} into ${receipt.base} (${receipt.baseSha.slice(0, 12)}), and they passed: ${receipt.steps.map((step) => step.command).join("; ")}.`,
    ],
    { cwd: root, stdio: "ignore" },
  );
  return { merged: true, head: view.headRefOid, receipt: result.receipt };
}

const [command, ...args] = process.argv.slice(2);
if (import.meta.url !== pathToFileURL(process.argv[1] ?? "").href) {
  // Imported by a test.
} else if (command === "merge" && /^\d+$/.test(args[0] ?? "")) {
  const result = merge(Number(args[0]));
  console.log(JSON.stringify(result));
  process.exit(result.merged ? 0 : 1);
} else if (command === "sync") {
  console.log(
    JSON.stringify(
      sync(option(args, "--repo", BACKUP), option(args, "--github", GITHUB)),
    ),
  );
} else if (command === "check") {
  const result = check(args);
  console.log(JSON.stringify(result));
  process.exit(result.passed ? 0 : 1);
} else {
  console.error(
    "Usage: node scripts/mini-backup.mjs check <pr> | check --head <ref> --base <ref> [--remote mini] | merge <pr> | sync",
  );
  process.exit(2);
}
