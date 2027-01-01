import { messageLinks } from "./message-links.ts";
import { randomUUID } from "node:crypto";
import { AdmissionCapacityError } from "./admission-errors.ts";
import { appOrigin } from "./agent-oauth.ts";
import { afterResponse } from "./after-response.ts";
import { ensure, ScopeConflictError, UserError } from "./domain.ts";
import type {
  Agent,
  Finding,
  Project,
  PullRequestCheck,
  Run,
  Snapshot,
} from "./domain.ts";
import { getFindingWorkflow } from "./finding-queue.ts";
import { gh, github, userAccessToken } from "./github-deployments.ts";
import { command, enqueue } from "./hosted-runs.ts";
import { log, withLogContext } from "./operational-logs.ts";
import { database, PostgresStore } from "./postgres.ts";
import {
  findingPictures,
  MAX_EARLIER_FINDINGS,
  previewComment,
  previewContext,
  previewMarker,
  previewResult,
  readPictures,
  withPublicReason,
} from "./preview-report.ts";
import type {
  EarlierFinding,
  PreviewContext,
  PreviewResult,
} from "./preview-report.ts";
import { checkPictureUrl } from "./check-pictures.ts";
import { runCost } from "./costs.ts";
import type { Picture } from "./picture-frame.ts";
import { runFinished } from "./run-transitions.ts";
import { allSettled, claimTogether } from "./settled.ts";
import { activeLuxTest } from "./self-test.ts";

// A preview check tests one pull request commit on its preview deployment and
// keeps one results comment on the pull request.
//
//   deployment succeeds ──▶ waiting
//   waiting ──commit is the open PR's head, within limits──▶ running
//   waiting ──agent or hosted capacity busy, or GitHub is down──▶ waiting
//   waiting ──fork, no open PR, old commit, limit, refused start──▶ skipped
//   waiting ──two hours pass──▶ skipped
//   waiting or running ──a newer commit of the same PR──▶ superseded
//                                            (its run is asked to stop)
//   running ──run ends──▶ reporting
//   running ──run record is gone──▶ failed
//   reporting ──comment saved──▶ reported
//   reporting ──GitHub error, under five attempts──▶ reporting, with backoff
//   reporting ──fifth error──▶ failed
//
// reported, skipped, superseded, and failed are final. A check starts at most
// one paid run. Starting the run and leaving waiting commit together.

export const PREVIEW_CHECKS_PER_PULL = 5;
const WAIT_LIMIT_MS = 2 * 60 * 60 * 1000;
const COMMENT_ATTEMPTS = 5;
const LEASE = "2 minutes";

type State =
  | "waiting"
  | "running"
  | "reporting"
  | "reported"
  | "skipped"
  | "superseded"
  | "failed";
type Check = {
  id: string;
  owner: string;
  rule_id: string;
  repository: string;
  deployment_id: string;
  sha: string;
  preview_origin: string;
  pull_number: number | null;
  pull_title: string | null;
  state: State;
  reason: string | null;
  run_id: string | null;
  context: PreviewContext | null;
  result: PreviewResult | null;
  comment_id: string | null;
  comment_url: string | null;
  attempts: number;
  created_at: Date;
};
type Rule = {
  agent_id: string;
  installation_id: string;
  repository_id: string;
  enabled: boolean;
  max_runs_per_day: number;
};

// Keeps a check waiting. Every other refusal ends it.
class NotYet extends Error {}

// The preview URL comes from whoever can create deployments in the repository.
// Only a public HTTPS site can be a target; Lux resolves the host again before
// each request.
export function previewOrigin(value: string | null | undefined) {
  let url: URL;
  try {
    url = new URL(value || "");
  } catch {
    return undefined;
  }
  const host = url.hostname;
  if (
    url.protocol !== "https:" ||
    url.port ||
    url.username ||
    url.password ||
    !host.includes(".") ||
    /^[\d.]+$|:/.test(host) ||
    /\.(local|internal|localhost|home|lan)$/.test(host)
  )
    return undefined;
  return url.origin;
}

export async function receivePreviewDeployment(
  store: PostgresStore,
  ruleId: string,
  event: {
    repository: string;
    deploymentId: number;
    environment: string;
    sha?: string;
    url?: string | null;
  },
) {
  const origin = previewOrigin(event.url);
  const problem =
    event.environment !== "preview"
      ? "This repository deploys more than one preview per commit. Lux supports one."
      : !event.sha || !/^[a-f0-9]{40}$/.test(event.sha)
        ? "GitHub did not say which commit was deployed."
        : !origin
          ? "The deployment has no public HTTPS preview URL."
          : undefined;
  if (problem) return setLastResult(store, ruleId, problem);
  const id = randomUUID();
  const added = await store.query(
    `INSERT INTO lux_preview_checks(id,owner,rule_id,repository,deployment_id,sha,preview_origin)
     VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING RETURNING id`,
    [
      id,
      store.owner,
      ruleId,
      event.repository,
      event.deploymentId,
      event.sha,
      origin,
    ],
  );
  if (!added.rowCount) return;
  // Old results are history only. Keep the table small.
  await store.query(
    `DELETE FROM lux_preview_checks WHERE rule_id=$1 AND created_at<now()-interval '90 days'
     AND state IN ('reported','skipped','superseded','failed')`,
    [ruleId],
  );
  // Start now when possible. The scheduler covers a response that ends early.
  afterResponse(async () => {
    await advancePreviewChecks();
  });
}

async function setLastResult(
  store: PostgresStore,
  ruleId: string,
  result: string,
  runId?: string,
) {
  await store.query(
    "UPDATE lux_deployment_rules SET last_result=$3,last_run_id=COALESCE($4,last_run_id),updated_at=now() WHERE owner=$1 AND id=$2",
    [store.owner, ruleId, result, runId ?? null],
  );
}

// Moves a check only from the state it was read in, so two workers cannot both
// move it. Returns false when another worker already did.
async function move(
  store: PostgresStore,
  check: Check,
  state: State,
  fields: {
    reason?: string;
    runId?: string;
    context?: PreviewContext;
    result?: PreviewResult;
    commentId?: number;
    commentUrl?: string;
  } = {},
) {
  return store.transaction(async () => {
    const moved = await store.query(
      `UPDATE lux_preview_checks SET state=$4,reason=$5,run_id=COALESCE($6,run_id),
         context=CASE WHEN $4='running' THEN $7::jsonb END,
         comment_id=COALESCE($8,comment_id),comment_url=COALESCE($9,comment_url),
         result=COALESCE($10,result),
         attempts=0,next_attempt_at=now(),updated_at=now()
       WHERE owner=$1 AND id=$2 AND state=$3 RETURNING id`,
      [
        store.owner,
        check.id,
        check.state,
        state,
        fields.reason ?? null,
        fields.runId ?? null,
        fields.context ? JSON.stringify(fields.context) : null,
        fields.commentId ?? null,
        fields.commentUrl ?? null,
        fields.result ? JSON.stringify(fields.result) : null,
      ],
    );
    if (!moved.rowCount) return false;
    const pull = check.pull_number
      ? `Pull request #${check.pull_number}: `
      : "";
    const result = {
      waiting: undefined,
      superseded: undefined,
      reporting: undefined,
      running: "testing the preview.",
      reported: "results posted.",
      skipped: fields.reason,
      failed: fields.reason,
    }[state];
    if (result)
      await setLastResult(store, check.rule_id, pull + result, fields.runId);
    return true;
  });
}

const defer = (store: PostgresStore, check: Check, minutes: number) =>
  store.query(
    `UPDATE lux_preview_checks SET next_attempt_at=now()+make_interval(mins=>$3),updated_at=now()
     WHERE owner=$1 AND id=$2 AND state IN ('waiting','reporting')`,
    [store.owner, check.id, minutes],
  );

async function readRule(store: PostgresStore, check: Check) {
  const rule = (
    await store.query(
      "SELECT agent_id,installation_id,repository_id,enabled,max_runs_per_day FROM lux_deployment_rules WHERE owner=$1 AND id=$2",
      [store.owner, check.rule_id],
    )
  ).rows[0] as Rule | undefined;
  ensure(rule, "The rule was removed.", 409);
  return rule;
}

// The open pull request whose newest commit this check deployed.
async function findPull(check: Check, rule: Rule, token: string) {
  // A repository that moved is reported first.
  const [, found] = await allSettled([
    github(gh.repositoryId, `/repos/${check.repository}`, token).then(
      (repository) =>
        ensure(
          repository.id === Number(rule.repository_id),
          "GitHub repository access changed.",
          409,
        ),
    ),
    github(
      gh.commitPulls,
      `/repos/${check.repository}/commits/${check.sha}/pulls?per_page=100`,
      token,
    ),
  ]);
  const pulls = found.filter(
    (pull) =>
      pull.state === "open" && pull.base.repo.id === Number(rule.repository_id),
  );
  ensure(pulls.length, "This commit has no open pull request.", 409);
  const pull = pulls.find((item) => item.head.sha === check.sha);
  ensure(pull, "The pull request has a newer commit.", 409);
  return pull;
}

// A run on unmerged code gets the agent's instructions and limits, and nothing
// that could reach another system.
export function previewSnapshot(
  agent: Agent,
  project: Project,
  origin: string,
): Snapshot {
  return {
    agent: {
      ...agent,
      intervalMinutes: 0,
      cronExpression: undefined,
      additionalOrigins: undefined,
      apiCredentials: undefined,
      inputFiles: undefined,
      mcpTools: [],
      ...(agent.software
        ? { software: { ...agent.software, credentials: [] } }
        : {}),
    },
    project: { ...project, origin, allowLocal: false, mcps: [] },
  };
}

export function requirePreviewAgent(agent: Agent) {
  ensure(
    agent.execution !== "local_worker",
    "Preview checks run in the hosted sandbox. Choose a hosted agent.",
    409,
  );
  ensure(
    !agent.regression && !agent.nativeRegression,
    "Choose a testing agent. A saved regression test checks one bug only.",
    409,
  );
}

// Open findings from earlier commits of this pull request that no later commit
// is known to fix.
async function earlierFindings(
  store: PostgresStore,
  repository: string,
  number: number,
) {
  const { states } = await getFindingWorkflow(store);
  const open = states
    .filter((state) => state.category === "open")
    .map((state) => state.key);
  const rows = (
    await store.query(
      `SELECT data FROM lux_records WHERE owner=$1 AND kind='finding'
       AND data#>>'{pullRequest,repository}'=$2 AND data#>>'{pullRequest,number}'=$3
       AND data->>'status' IN ('suspected','confirmed') AND coalesce(data->>'duplicateOf','')=''
       AND coalesce(data->>'queueState','triage')=ANY($4::text[])
       ORDER BY sequence DESC LIMIT $5`,
      [store.owner, repository, String(number), open, MAX_EARLIER_FINDINGS],
    )
  ).rows.map((row) => row.data as Finding);
  return rows.map(
    ({ id, title, expected, actual, steps, surface }): EarlierFinding => {
      // The old preview host is gone or stale; keep only the page.
      const url = URL.canParse(surface) ? new URL(surface) : undefined;
      return {
        id,
        title,
        expected,
        actual,
        steps,
        path: url ? url.pathname + url.search : surface,
      };
    },
  );
}

// Ends every other unfinished check of this pull request. Its run stops, so one
// pull request never pays for two commits at once.
async function supersedeOthers(
  store: PostgresStore,
  check: Check,
  number: number,
) {
  const others = (
    await store.query(
      `SELECT * FROM lux_preview_checks WHERE owner=$1 AND rule_id=$2 AND pull_number=$3 AND id<>$4
       AND sha<>$5 AND state IN ('waiting','running')`,
      [store.owner, check.rule_id, number, check.id, check.sha],
    )
  ).rows as Check[];
  for (const other of others) {
    const moved = await move(store, other, "superseded", {
      reason: "A newer commit replaced this one.",
    });
    if (!moved || !other.run_id) continue;
    const run = await store.get("run", other.run_id);
    if (!runFinished(run) && !["stopping", "cleaning"].includes(run.state))
      await command(
        store,
        run.id,
        "stop",
        undefined,
        "A newer commit replaced this one",
      );
  }
}

async function admit(store: PostgresStore, check: Check) {
  const rule = await readRule(store, check);
  ensure(rule.enabled, "The rule was turned off.", 409);
  const agent = await store.get("agent", rule.agent_id);
  ensure(
    agent.maxCostCents && agent.maxCostCents > 0,
    "Set a cost limit on this agent first.",
    409,
  );
  requirePreviewAgent(agent);
  const busy = async () => {
    const active = await store.active();
    return (
      !!activeLuxTest(active) || active.some((run) => run.agentId === agent.id)
    );
  };
  // While waiting for the agent, do not ask GitHub the same question again.
  if (check.pull_number && (await busy())) throw new NotYet();
  const token = await userAccessToken(store, Number(rule.installation_id));
  const pull = await findPull(check, rule, token);
  const title = pull.title.slice(0, 300);
  if (!check.pull_number) {
    await store.query(
      "UPDATE lux_preview_checks SET pull_number=$3,pull_title=$4,updated_at=now() WHERE owner=$1 AND id=$2",
      [store.owner, check.id, pull.number, title],
    );
    check.pull_number = pull.number;
  }
  ensure(
    pull.head.repo?.id === Number(rule.repository_id),
    "Lux does not test pull requests from forks.",
    409,
  );
  const repeated = await store.query(
    `SELECT 1 FROM lux_preview_checks WHERE owner=$1 AND rule_id=$2 AND sha=$3 AND id<>$4
     AND state IN ('running','reporting','reported','failed')`,
    [store.owner, check.rule_id, check.sha, check.id],
  );
  ensure(!repeated.rowCount, "This commit was already checked.", 409);
  await supersedeOthers(store, check, pull.number);
  const { total, pulls } = (
    await store.query(
      `SELECT count(*)::int AS total, count(*) FILTER (WHERE pull_number=$3)::int AS pulls
       FROM lux_preview_checks WHERE owner=$1 AND rule_id=$2 AND run_id IS NOT NULL
       AND created_at>now()-interval '24 hours'`,
      [store.owner, check.rule_id, pull.number],
    )
  ).rows[0] as { total: number; pulls: number };
  ensure(
    total < rule.max_runs_per_day,
    "Daily deployment run limit reached.",
    409,
  );
  ensure(
    pulls < PREVIEW_CHECKS_PER_PULL,
    `This pull request reached its limit of ${PREVIEW_CHECKS_PER_PULL} checks per day.`,
    409,
  );
  if (await busy()) throw new NotYet();
  const [files, earlier, project] = await Promise.all([
    github(
      gh.pullFiles,
      `/repos/${check.repository}/pulls/${pull.number}/files?per_page=100`,
      token,
    ),
    earlierFindings(store, check.repository, pull.number),
    store.get("project", agent.projectId),
  ]);
  const context = previewContext(pull, files, earlier);
  const pullRequest: PullRequestCheck = {
    repository: check.repository,
    number: pull.number,
    title,
    url: `https://github.com/${check.repository}/pull/${pull.number}`,
    sha: check.sha,
  };
  await store.transaction(async () => {
    // The account lock is held, so a newer commit either ended this check
    // already or will find its run.
    const current = await store.query(
      "SELECT 1 FROM lux_preview_checks WHERE owner=$1 AND id=$2 AND state='waiting' FOR UPDATE",
      [store.owner, check.id],
    );
    if (!current.rowCount) return;
    if (await busy()) throw new NotYet();
    const run = await enqueue(
      store,
      agent.id,
      false,
      undefined,
      "deployment",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        snapshot: previewSnapshot(agent, project, check.preview_origin),
        pullRequest,
      },
    );
    await store.update("run", run.id, {
      deployment: {
        repository: check.repository,
        deploymentId: Number(check.deployment_id),
        environment: "preview",
        url: `https://github.com/${check.repository}/deployments/${check.deployment_id}`,
      },
    });
    await move(store, check, "running", { runId: run.id, context });
  });
}

async function advanceWaiting(store: PostgresStore, check: Check) {
  try {
    await admit(store, check);
  } catch (error) {
    // GitHub outages and limits and full capacity pass. Any other refusal needs a person,
    // so trying again would only repeat it.
    const temporary =
      !(error instanceof UserError) ||
      error instanceof AdmissionCapacityError ||
      error instanceof ScopeConflictError ||
      error.status === 429 ||
      error.status >= 500;
    if (!temporary)
      return move(store, check, "skipped", { reason: error.message });
    if (!(error instanceof NotYet) && !(error instanceof UserError))
      log.error("A preview check could not start yet.", check.id, error);
    if (Date.now() - check.created_at.getTime() > WAIT_LIMIT_MS)
      return move(store, check, "skipped", {
        reason: "This check waited two hours without a chance to start.",
      });
    await defer(store, check, error instanceof NotYet ? 1 : 3);
  }
}

// A later commit fixed these. The run that saw the fix is the evidence.
async function closeFixedFindings(
  store: PostgresStore,
  run: Run,
  result: PreviewResult,
) {
  const fixed = result.earlier.filter((item) => item.status === "fixed");
  if (!fixed.length) return;
  const { states } = await getFindingWorkflow(store);
  const done = states.find((state) => state.category === "done");
  if (!done) return;
  for (const { id } of fixed) {
    const finding = await store.get("finding", id);
    const from = finding.queueState || "triage";
    if (states.find((state) => state.key === from)?.category !== "open")
      continue;
    const reason = `Fixed on pull request #${run.pullRequest!.number} at commit ${run.pullRequest!.sha.slice(0, 7)}.`;
    await store.update("finding", id, {
      queueState: done.key,
      closeReason: reason,
    });
    await store.query(
      `INSERT INTO lux_finding_activity(owner,id,finding_id,actor_user_id,kind,from_value,to_value,reason)
       VALUES($1,$2,$3,'lux','state',$4::jsonb,$5::jsonb,$6)`,
      [
        store.owner,
        randomUUID(),
        id,
        JSON.stringify(from),
        JSON.stringify(done.key),
        reason,
      ],
    );
  }
}

const pictureIds = (finding: Finding) => [
  ...(finding.stepEvidenceIds ?? []),
  ...finding.evidenceIds,
];
async function findingsById(store: PostgresStore, ids: string[]) {
  const rows = ids.length
    ? (
        await store.query(
          "SELECT data FROM lux_records WHERE owner=$1 AND kind='finding' AND id=ANY($2::uuid[])",
          [store.owner, ids],
        )
      ).rows
    : [];
  return new Map(
    rows.map((row) => [(row.data as Finding).id, row.data as Finding]),
  );
}

async function advanceRunning(store: PostgresStore, check: Check) {
  let run: Run;
  try {
    run = await store.get("run", check.run_id!);
  } catch (error) {
    if (!(error instanceof UserError && error.status === 404)) throw error;
    return move(store, check, "failed", { reason: "The run was deleted." });
  }
  if (!runFinished(run)) return;
  const earlier = check.context?.earlierFindings || [];
  // The comment is written once here, so every retry posts the same text.
  const findings = (await store.forRun("finding", run.id)).filter((finding) =>
    ["suspected", "confirmed"].includes(finding.status),
  );
  const saved = await findingsById(
    store,
    earlier.map((item) => item.id),
  );
  const named = [
    ...[...findings, ...saved.values()].flatMap(pictureIds),
    ...(run.previewReport?.earlierFindings ?? []).flatMap(
      (item) => item.evidenceId ?? [],
    ),
  ];
  const pictures = await readPictures(store, named);
  const own = new Set(
    (
      await store.forRun("evidence", run.id, false, {
        ids: [...pictures.keys()],
      })
    ).map((item) => item.id),
  );
  const result = previewResult(run, findings, earlier, own);
  const last = (finding: Finding | undefined) => {
    const picture = finding && findingPictures(finding, pictures).at(-1);
    return picture && checkPictureUrl(finding.runId, picture.evidenceId);
  };
  const body = previewComment({
    checkId: check.id,
    ruleId: check.rule_id,
    run,
    pull: run.pullRequest!,
    result,
    findings: findings.map((finding) => ({
      ...finding,
      picture: last(finding),
    })),
    earlier: earlier.map((item) => {
      const after = result.earlier.find((known) => known.id === item.id);
      return {
        ...item,
        before: last(saved.get(item.id)),
        after: after?.evidenceId && checkPictureUrl(run.id, after.evidenceId),
      };
    }),
    links: await messageLinks(appOrigin(), "github"),
  });
  const moved = await store.transaction(async () => {
    if (!(await move(store, check, "reporting", { reason: body, result })))
      return false;
    await closeFixedFindings(store, run, result);
    return true;
  });
  if (moved)
    await advanceReporting(store, {
      ...check,
      state: "reporting",
      reason: body,
      attempts: 0,
    });
}

async function publish(store: PostgresStore, check: Check) {
  const rule = await readRule(store, check);
  const [token, run] = await Promise.all([
    userAccessToken(store, Number(rule.installation_id)),
    store.get("run", check.run_id!).catch((error: unknown) => {
      if (error instanceof UserError && error.status === 404) return undefined;
      throw error;
    }),
  ]);
  const comment = withPublicReason(check.reason!, run);
  const path = `/repos/${check.repository}/issues`;
  const write = (target: string, method: "POST" | "PATCH") =>
    github(gh.savedComment, target, token, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ body: comment }),
    });
  // Look for the marker each time instead of trusting a saved ID. This also
  // finds a comment whose creation response was lost.
  const marker = previewMarker(check.rule_id);
  const readComments = (page: number) =>
    github(
      gh.comments,
      `${path}/${check.pull_number}/comments?per_page=100&page=${page}`,
      token,
    );
  const [user, first] = await Promise.all([
    github(gh.user, "/user", token),
    readComments(1),
  ]);
  for (let page = 1; page <= 5; page++) {
    const comments = page === 1 ? first : await readComments(page);
    const mine = comments.find(
      (comment) =>
        comment.id &&
        comment.user.login === user.login &&
        comment.body?.startsWith(marker),
    );
    if (mine) return write(`${path}/comments/${mine.id}`, "PATCH");
    if (comments.length < 100) break;
  }
  return write(`${path}/${check.pull_number}/comments`, "POST");
}

async function advanceReporting(store: PostgresStore, check: Check) {
  const newer = await store.query(
    `SELECT 1 FROM lux_preview_checks WHERE owner=$1 AND rule_id=$2 AND pull_number=$3
     AND state='reported' AND created_at>$4 LIMIT 1`,
    [store.owner, check.rule_id, check.pull_number, check.created_at],
  );
  if (newer.rowCount)
    return move(store, check, "superseded", {
      reason: "A newer commit replaced this one.",
    });
  try {
    const comment = await publish(store, check);
    await move(store, check, "reported", {
      commentId: comment.id,
      commentUrl: comment.html_url,
    });
  } catch (error) {
    const attempts = check.attempts + 1;
    log.error("A preview result was not posted.", check.id, error);
    if (attempts >= COMMENT_ATTEMPTS)
      return move(store, check, "failed", {
        reason:
          "Lux could not comment on the pull request. Check that the Lux GitHub app has Pull requests write access.",
      });
    await store.query(
      "UPDATE lux_preview_checks SET attempts=$3 WHERE owner=$1 AND id=$2 AND state='reporting'",
      [store.owner, check.id, attempts],
    );
    await defer(store, check, attempts * attempts);
  }
}

// Checks with something to do now. A running check is due when its run ended.
const READY = `(c.state IN ('waiting','reporting') OR (c.state='running' AND NOT EXISTS (
  SELECT 1 FROM lux_records r WHERE r.owner=c.owner AND r.kind='run' AND r.id=c.run_id
  AND r.data->>'state' NOT IN ('completed','stopped','failed')
  AND NOT (r.data->>'state'='blocked' AND r.data->>'completedAt' IS NOT NULL))))`;
export const previewCheckDueSql = `SELECT min(c.next_attempt_at) FROM lux_preview_checks c WHERE ${READY}`;

export async function advancePreviewChecks(
  limit = 10,
  deadline = Date.now() + 15000,
) {
  let advanced = 0;
  const claim = async (busy: string[]) => {
    if (Date.now() >= deadline) return;
    // The lease keeps a second worker off this check while GitHub responds.
    // created_at order lets the newest commit go last and replace the others.
    return (
      await database().query(
        `UPDATE lux_preview_checks SET next_attempt_at=now()+interval '${LEASE}' WHERE id=(
           SELECT c.id FROM lux_preview_checks c WHERE c.next_attempt_at<=now() AND ${READY}
           AND NOT c.owner=ANY($1::text[])
           ORDER BY c.created_at LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING *`,
        [busy],
      )
    ).rows[0] as Check | undefined;
  };
  const step = (check: Check) => {
    advanced++;
    return withLogContext({ owner: check.owner }, async () => {
      const store = new PostgresStore(check.owner);
      const advance = {
        waiting: advanceWaiting,
        running: advanceRunning,
        reporting: advanceReporting,
      }[check.state as "waiting" | "running" | "reporting"];
      await advance(store, check).catch((error: unknown) =>
        // The lease ends on its own, so the scheduler tries again.
        log.error("A preview check needs another attempt.", check.id, error),
      );
    });
  };
  // One customer's checks stay in order. The other customers don't wait while
  // GitHub answers for them. A start holds a database connection, so keep some
  // free for other work.
  await claimTogether(limit, claim, step, {
    group: (check) => check.owner,
    atOnce: 3,
  });
  return advanced;
}

const LISTED = `id,rule_id,repository,sha,preview_origin,pull_number,pull_title,state,
  CASE WHEN state<>'reporting' THEN reason END AS reason,run_id,result,comment_url,created_at`;

function checkView(row: Check) {
  return {
    id: row.id,
    ruleId: row.rule_id,
    repository: row.repository,
    sha: row.sha,
    previewUrl: row.preview_origin,
    pullRequest: row.pull_number
      ? {
          number: row.pull_number,
          title: row.pull_title ?? "",
          url: `https://github.com/${row.repository}/pull/${row.pull_number}`,
        }
      : undefined,
    state: row.state,
    reason: row.reason ?? undefined,
    runId: row.run_id ?? undefined,
    result: row.result ?? undefined,
    commentUrl: row.comment_url ?? undefined,
    createdAt: row.created_at.toISOString(),
  };
}
export type PreviewCheckView = ReturnType<typeof checkView>;

export async function listPreviewChecks(store: PostgresStore, limit: number) {
  const rows = (
    await store.query(
      `SELECT ${LISTED} FROM lux_preview_checks WHERE owner=$1 ORDER BY created_at DESC LIMIT $2`,
      [store.owner, limit],
    )
  ).rows as Check[];
  return { checks: rows.map(checkView) };
}

export type PreviewBug = Pick<
  Finding,
  | "id"
  | "projectId"
  | "status"
  | "surface"
  | "title"
  | "severity"
  | "impact"
  | "expected"
  | "actual"
  | "steps"
  | "suggestedFix"
  | "verification"
> & {
  // checking: an earlier bug that the current run has not reported on yet.
  state: "open" | "fixed" | "not_checked" | "checking";
  // Steps to the bug, in order. The last one shows it.
  pictures: Picture[];
  fixed?: { sha: string; picture?: Picture };
};

// The bugs a run found, and the later commits that may have fixed them.
async function foundHere(store: PostgresStore, row: Check, run: Run) {
  const found = (await store.forRun("finding", run.id)).filter((finding) =>
    ["suspected", "confirmed"].includes(finding.status),
  );
  const later = found.length
    ? ((
        await store.query(
          `SELECT sha,result FROM lux_preview_checks WHERE owner=$1 AND repository=$2 AND pull_number=$3
           AND created_at>$4 AND result IS NOT NULL ORDER BY created_at`,
          [store.owner, row.repository, row.pull_number, row.created_at],
        )
      ).rows as { sha: string; result: PreviewResult }[])
    : [];
  return { found, later };
}

// The live view while the run works, and proof of what it opened after.
async function latestPictures(store: PostgresStore, runId: string) {
  const { rows } = await store.query(
    `SELECT id FROM (SELECT id,sequence FROM lux_records WHERE owner=$1 AND kind='evidence'
       AND data->>'runId'=$2 AND data->'observation'->>'hasScreenshot'='true'
       ORDER BY sequence DESC LIMIT 6) latest ORDER BY sequence`,
    [store.owner, runId],
  );
  return rows.map((item) => item.id as string);
}

async function pullCommits(store: PostgresStore, row: Check) {
  if (!row.pull_number) return [];
  const { rows } = await store.query(
    `SELECT ${LISTED} FROM lux_preview_checks WHERE owner=$1 AND repository=$2 AND pull_number=$3
     AND run_id IS NOT NULL ORDER BY created_at DESC LIMIT 10`,
    [store.owner, row.repository, row.pull_number],
  );
  return rows as Check[];
}

// One check with everything its page needs. id is a check or its run.
export async function readPreviewCheck(store: PostgresStore, id: string) {
  const row = (
    await store.query(
      `SELECT ${LISTED},context FROM lux_preview_checks WHERE owner=$1 AND (id=$2 OR run_id=$2)`,
      [store.owner, id],
    )
  ).rows[0] as Check | undefined;
  ensure(row, "Preview check not found.", 404);
  const earlier =
    row.result?.earlier ??
    row.context?.earlierFindings.map(({ id }) => ({
      id,
      status: "checking" as const,
      evidenceId: undefined,
    })) ??
    [];
  const savedRun = async () => {
    const run = await store.get("run", row.run_id!).catch((error: unknown) => {
      if (error instanceof UserError && error.status === 404) return undefined;
      throw error;
    });
    if (!run) return undefined;
    const [found, latest, cost] = await Promise.all([
      foundHere(store, row, run),
      latestPictures(store, run.id),
      runCost(store, run),
    ]);
    return { run, ...found, latest, cost };
  };
  const [saved, earlierFindings, commits] = await Promise.all([
    row.run_id ? savedRun() : undefined,
    findingsById(
      store,
      earlier.map((item) => item.id),
    ),
    pullCommits(store, row),
  ]);
  const { run, found = [], later = [], latest = [], cost } = saved ?? {};
  const fixOf = (id: string) => {
    for (const check of later) {
      const item = check.result.earlier.find(
        (known) => known.id === id && known.status === "fixed",
      );
      if (item) return { sha: check.sha, evidenceId: item.evidenceId };
    }
    return undefined;
  };
  const bugs = [
    ...found.map((finding) => ({
      finding,
      state: "open" as const,
      fix: fixOf(finding.id),
    })),
    ...earlier.flatMap((item) => {
      const finding = earlierFindings.get(item.id);
      if (!finding) return [];
      return [
        {
          finding,
          state:
            item.status === "still_failing" ? ("open" as const) : item.status,
          fix:
            item.status === "fixed"
              ? { sha: row.sha, evidenceId: item.evidenceId }
              : undefined,
        },
      ];
    }),
  ];
  const pictures = await readPictures(store, [
    ...latest,
    ...bugs.flatMap(({ finding, fix }) => [
      ...pictureIds(finding),
      ...(fix?.evidenceId ? [fix.evidenceId] : []),
    ]),
  ]);
  return {
    ...checkView(row),
    tests: {
      tested: run?.previewReport?.tested ?? [],
      notTested: run?.previewReport?.notTested ?? [],
    },
    bugs: bugs.map(({ finding, state, fix }): PreviewBug => {
      const after = fix?.evidenceId && pictures.get(fix.evidenceId);
      return {
        id: finding.id,
        projectId: finding.projectId,
        status: finding.status,
        surface: finding.surface,
        title: finding.title,
        severity: finding.severity,
        impact: finding.impact,
        expected: finding.expected,
        actual: finding.actual,
        steps: finding.steps,
        suggestedFix: finding.suggestedFix,
        verification: finding.verification,
        state: fix ? "fixed" : state,
        pictures: findingPictures(finding, pictures),
        ...(fix
          ? { fixed: { sha: fix.sha, ...(after ? { picture: after } : {}) } }
          : {}),
      };
    }),
    latest: latest.flatMap((id) => pictures.get(id) ?? []),
    commits: commits.map(checkView),
    cost: cost
      ? {
          spentMicros: cost.totalEstimatedMicros,
          limitMicros: cost.budgetMicros,
          known: !cost.meteringUnknown && cost.status !== "incomplete",
        }
      : undefined,
  };
}
export type PreviewCheckDetail = Awaited<ReturnType<typeof readPreviewCheck>>;
