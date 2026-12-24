// Approves waiting checks from outside contributors a person approved recently.
//
// The repository asks for approval on every pull request from outside the team.
// The first run a person lets start begins 30 days of trust for its author, and
// automatic approvals do not extend it. The dates come from the run history, so
// there is no list to keep. Changes to .github always wait for a person: they
// choose which machine and which commands run.
const TRUST_DAYS = 30;
const DAY = 86_400_000;
const STARTED = ["success", "failure", "timed_out"];

async function api(path, method = "GET") {
  const response = await fetch(
    `${process.env.GITHUB_API_URL || "https://api.github.com"}/repos/${process.env.GITHUB_REPOSITORY}${path}`,
    {
      method,
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${process.env.GH_TOKEN}`,
      },
      signal: AbortSignal.timeout(10_000),
    },
  );
  if (!response.ok)
    throw Error(`${method} ${path} returned ${response.status}.`);
  return response.json();
}

async function recentRuns(login) {
  // Two trust periods: enough to find where the current one began.
  const since = new Date(Date.now() - 2 * TRUST_DAYS * DAY).toISOString();
  const runs = [];
  for (let page = 1; page <= 10; page++) {
    const { workflow_runs: found } = await api(
      `/actions/workflows/check.yml/runs?event=pull_request&actor=${encodeURIComponent(login)}&created=${encodeURIComponent(`>=${since}`)}&per_page=100&page=${page}`,
    );
    runs.push(...found);
    if (found.length < 100) break;
  }
  return runs;
}

export function trustedUntil(login, runs) {
  const starts = runs
    .filter(
      (run) =>
        run.actor.login === login &&
        STARTED.includes(run.conclusion) &&
        run.head_repository?.full_name !== process.env.GITHUB_REPOSITORY,
    )
    .map((run) => Date.parse(run.created_at))
    .sort((a, b) => a - b);
  let until = 0;
  // A run that started after trust ended was approved by a person again.
  for (const start of starts)
    if (start >= until) until = start + TRUST_DAYS * DAY;
  return until;
}

async function reasonToWait(run) {
  const login = run.actor.login;
  if (Date.now() >= trustedUntil(login, await recentRuns(login)))
    return `${login} needs a person's approval.`;
  const head = `${run.head_repository.owner.login}:${run.head_branch}`;
  const [pull] = await api(
    `/pulls?state=open&head=${encodeURIComponent(head)}`,
  );
  if (pull?.head.sha !== run.head_sha) return "A newer commit replaced it.";
  const files = [];
  for (let page = 1; files.length < pull.changed_files; page++) {
    const found = await api(
      `/pulls/${pull.number}/files?per_page=100&page=${page}`,
    );
    if (!found.length) return "GitHub did not list every changed file.";
    files.push(...found);
  }
  if (
    files.some(({ filename, previous_filename: old }) =>
      [filename, old].some((path) => path?.startsWith(".github/")),
    )
  )
    return "It changes .github.";
  return null;
}

const { workflow_runs: waiting } = await api(
  "/actions/workflows/check.yml/runs?event=pull_request&status=action_required&per_page=50",
);
for (const run of waiting.filter(
  ({ conclusion, head_repository: from }) =>
    conclusion === "action_required" && from,
))
  try {
    const reason = await reasonToWait(run);
    if (!reason) await api(`/actions/runs/${run.id}/approve`, "POST");
    console.log(`Run ${run.id}: ${reason ?? "approved."}`);
  } catch (error) {
    console.error(`Run ${run.id}: ${error.message}`);
    process.exitCode = 1;
  }
