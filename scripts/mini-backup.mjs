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
// Provision the worker from a trusted checkout before running checks:
//   podman build -t localhost/lux-mini-check:node24-bun1.4.5 -f .github/mini-check.Containerfile .github
// On macOS use a running Podman machine. The engine must not inject host
// mounts or secrets via its own configuration.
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
  if (workflow.includes("run: node scripts/ci-feedback.mjs --base")) {
    if (!/^[a-f0-9]{40}$/.test(baseSha || ""))
      throw new Error("Affected feedback needs the exact merge base.");
    commands.push(["node", ["scripts/ci-feedback.mjs", "--base", baseSha]]);
  }
  return commands;
}

const workerImage = "localhost/lux-mini-check:node24-bun1.4.5";
const checkout = "/home/node/checkout";
const sha = /^[a-f0-9]{40}$/;

// Transfer only objects reachable from the two selected commits. The worker
// never gets a mount of the controller checkout, Git directory, or home.
function makePack(path, base, head) {
  const fd = openSync(path, "wx", 0o600);
  try {
    execFileSync("git", ["pack-objects", "--stdout", "--revs"], {
      cwd: root,
      input: `${base}\n${head}\n`,
      stdio: ["pipe", fd, "pipe"],
    });
  } finally {
    closeSync(fd);
  }
}

function runChecks(receipt) {
  if (!sha.test(receipt.baseSha) || !sha.test(receipt.head))
    throw new Error("Backup checks require exact commit IDs.");
  const dir = mkdtempSync(join(tmpdir(), "lux-mini-check-"));
  const container = `lux-mini-check-${randomUUID()}`;
  const pack = join(dir, "commits.pack");
  const podman = (...args) =>
    execFileSync("podman", args, { cwd: root, encoding: "utf8" }).trim();
  let createdContainer = false;
  try {
    makePack(pack, receipt.baseSha, receipt.head);
    podman(
      "create",
      "--name",
      container,
      "--pull=never",
      "--user=1000:1000",
      "--cap-drop=all",
      "--security-opt=no-new-privileges",
      "--image-volume=ignore",
      "--http-proxy=false",
      "--unsetenv-all",
      "--env=HOME=/home/node",
      "--env=PATH=/usr/local/bin:/usr/bin:/bin",
      "--network=private",
      "--entrypoint=/usr/bin/sleep",
      workerImage,
      "infinity",
    );
    createdContainer = true;
    const mounts = JSON.parse(
      podman("inspect", "--format", "{{json .Mounts}}", container),
    );
    if (mounts?.length)
      throw new Error("Backup check worker must not mount host files.");
    podman("start", container);
    podman("exec", container, "git", "init", "-q", checkout);
    const fd = openSync(pack, "r");
    try {
      execFileSync(
        "podman",
        [
          "exec",
          "-i",
          "--workdir",
          checkout,
          container,
          "git",
          "index-pack",
          "--stdin",
        ],
        { cwd: root, stdio: [fd, "pipe", "pipe"] },
      );
    } finally {
      closeSync(fd);
    }
    const inCheckout = ["exec", "--workdir", checkout, container];
    podman(...inCheckout, "git", "checkout", "-q", "--detach", receipt.baseSha);

    const run = (command, args) => {
      const started = Date.now();
      const child = spawnSync("podman", [...inCheckout, command, ...args], {
        cwd: root,
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
      });
      const step = {
        command: [command, ...args].join(" "),
        exitCode: child.status ?? 1,
        seconds: (Date.now() - started) / 1000,
        outputTail:
          `${child.stdout ?? ""}${child.stderr ?? ""}${child.error ?? ""}`.slice(
            -4000,
          ),
      };
      receipt.steps.push(step);
      return step.exitCode === 0;
    };

    if (
      !run("git", [
        "-c",
        "user.name=Lux Mac mini CI",
        "-c",
        "user.email=mini-ci@lux.invalid",
        "merge",
        "--no-ff",
        "--no-edit",
        receipt.head,
      ])
    )
      return;
    receipt.mergeSha = podman(...inCheckout, "git", "rev-parse", "HEAD");
    const workflow = podman(
      ...inCheckout,
      "git",
      "show",
      "HEAD:.github/workflows/check.yml",
    );
    const commands = ciCommands(workflow, receipt.baseSha);
    if (!run("bun", ["install", "--frozen-lockfile"])) return;
    for (const [command, args] of commands) run(command, args);
  } finally {
    try {
      if (createdContainer) podman("rm", "--force", container);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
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
  const receipt = {
    host: hostname(),
    pr,
    head,
    base,
    baseSha,
    started: new Date().toISOString(),
    steps: [],
  };
  runChecks(receipt);
  receipt.finished = new Date().toISOString();
  receipt.passed =
    receipt.steps.length > 2 &&
    receipt.steps.every((step) => step.exitCode === 0);
  const output = join(root, "test-results/mini-ci");
  mkdirSync(output, { recursive: true });
  const file = join(output, `${head}.json`);
  writeFileSync(file, `${JSON.stringify(receipt, null, 2)}\n`);
  if (slug) {
    const failed = receipt.steps.find((step) => step.exitCode !== 0);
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
        `description=${
          receipt.passed
            ? `Passed on ${receipt.host}: ${receipt.steps
                .slice(2)
                .map((step) => step.command)
                .join(", ")}`
            : `Failed on ${receipt.host}: ${failed?.command ?? "no steps ran"}`
        }`.slice(0, 140),
      ],
      { cwd: root, stdio: "ignore" },
    );
  }
  return { passed: receipt.passed, receipt: file };
}

const BILLING = /payments have failed|spending limit|billing/i;
const PASSED = new Set(["SUCCESS", "SKIPPED", "NEUTRAL"]);

// GitHub CI may be bypassed only when billing stopped it, not when a check
// failed, is still running, or was cancelled.
export function billingBlock(checks) {
  const blocked = checks.filter(
    (check) =>
      check.status === "COMPLETED" &&
      check.conclusion === "FAILURE" &&
      check.annotations.some((message) => BILLING.test(message)),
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
      return { ...check, annotations };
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
