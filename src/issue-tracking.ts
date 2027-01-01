import { appOrigin } from "./agent-oauth.ts";
import { requireAccountNotDeleted } from "./account-status.ts";
import { ensure, UserError, type Finding } from "./domain.ts";
import { IssueNotFound } from "./user-error.ts";
import * as z from "zod";
import { findingIsFixedSql } from "./fix-check.ts";
import { findingCodePattern } from "./finding-code.ts";
import { installationRepositories } from "./github-deployments.ts";
import { githubIssueRestriction } from "./github-issue.ts";
import {
  githubIssueDraft,
  issueAllowedIn,
  privateIssueMessage,
} from "./github-issue-draft.ts";
import {
  createJiraIssue,
  findSentJiraIssue,
  jiraRecoveryInput,
  jiraUnconfirmed,
  jiraUnconfirmedElsewhere,
  requirePrivateJira,
} from "./jira.ts";
import {
  askQueueOwner,
  createLinearIssue,
  findSentLinearIssue,
  sentIssueLeftTeam,
  linearTeams,
  linkFromLinear,
  linkLinearIssue,
  pendingLinearTeam,
} from "./linear.ts";
import { messageLinks } from "./message-links.ts";
import type { PostgresStore } from "./postgres.ts";
import { digest } from "./secrets.ts";
import { eachTogether } from "./settled.ts";
import {
  currentWorkspaceRequest,
  requireWorkspaceGrant,
} from "./workspace-request.ts";
import { recordWorkspaceAudit } from "./workspace-audit-events.ts";
import { workspacePolicy } from "./workspace-policy.ts";
import { allSettled } from "./settled.ts";
import {
  issueActionInput,
  issueSettingsInput,
  type IssueSettings,
  type Tracker,
  type Destination,
} from "./issue-inputs.ts";

export type Route = IssueSettings & { label: string; active: boolean };
const lux: Destination = {
  tracker: "lux",
  destination: "",
  label: "Lux only",
  connection: "",
};
type Connection = { id: string; name: string; site: string; key: string };
async function connections(store: PostgresStore) {
  const { rows } = await store.query(
    `SELECT routing_id AS id,workspace_name AS name,'linear' AS tracker,'' AS site,'' AS key FROM lux_linear_connections WHERE owner=$1
    UNION ALL SELECT routing_id,project_name,'jira',site_url,project_key FROM lux_jira_connections WHERE owner=$1
    UNION ALL SELECT NULL,account_login,'github','',installation_id::text FROM lux_github_installations WHERE owner=$1`,
    [store.owner],
  );
  return {
    linear: rows.find((r) => r.tracker === "linear") as Connection | undefined,
    jira: rows.find((r) => r.tracker === "jira") as Connection | undefined,
    github: rows.filter((r) => r.tracker === "github") as Connection[],
  };
}

// This is the only picker that consults providers. Reads and previews use local
// records, including when the provider is unavailable.
export async function destinations(
  store: PostgresStore,
  tracker: Tracker,
  // Asks GitHub about this installation only.
  connection?: string,
): Promise<Destination[]> {
  if (tracker === "lux") return [lux];
  const c = await connections(store);
  if (tracker === "jira")
    return c.jira
      ? [
          {
            tracker,
            connection: c.jira.id,
            destination: c.jira.key,
            label: `${c.jira.name} (${c.jira.key}) · ${new URL(c.jira.site).host}`,
          },
        ]
      : [];
  if (tracker === "linear") {
    const id = c.linear?.id;
    return id
      ? (await linearTeams(store))
          .filter((t) => t.private === true)
          .map((t) => ({
            tracker,
            destination: t.id,
            label: t.name,
            connection: id,
          }))
      : [];
  }
  const found = new Map<string, Destination[]>();
  const installations = c.github.filter(
    ({ key }) => connection === undefined || key === connection,
  );
  await eachTogether(installations, async ({ key }) => {
    const options: Destination[] = [];
    found.set(key, options);
    for (let page = 1; page <= 10; page++) {
      const result = await installationRepositories(store, Number(key), page);
      for (const repo of result.repositories)
        if (repo.private === true)
          options.push({
            tracker,
            connection: key,
            destination: String(repo.id),
            label: repo.full_name,
          });
      if (!result.hasMore) break;
    }
  });
  return installations.flatMap(({ key }) => found.get(key) ?? []);
}

const routeColumns = `p.id,p.data->>'name' AS name,r.revision,COALESCE(r.tracker,CASE WHEN c.owner IS NOT NULL THEN 'linear' ELSE 'lux' END) AS tracker,
  COALESCE(r.mode,'manual') AS mode,COALESCE(r.destination,CASE WHEN c.owner IS NOT NULL THEN d.team_id::text ELSE '' END) AS destination,
  COALESCE(r.label,CASE WHEN c.owner IS NOT NULL THEN d.team_name ELSE 'Lux only' END) AS label,COALESCE(r.connection,c.routing_id::text,'') AS connection,
  CASE r.tracker WHEN 'linear' THEN EXISTS(SELECT FROM lux_linear_connections WHERE owner=p.owner AND routing_id::text=r.connection)
    WHEN 'jira' THEN EXISTS(SELECT FROM lux_jira_connections WHERE owner=p.owner AND routing_id::text=r.connection AND project_key=r.destination)
    WHEN 'github' THEN EXISTS(SELECT FROM lux_github_installations WHERE owner=p.owner AND installation_id::text=r.connection)
    ELSE true END AS active`;
export async function routes(store: PostgresStore, id?: string) {
  return (
    await store.query(
      `SELECT ${routeColumns} FROM lux_records p
    LEFT JOIN lux_issue_routes r ON r.owner=p.owner AND r.project_id=p.id
    LEFT JOIN lux_linear_project_defaults d ON d.owner=p.owner AND d.project_id=p.id
    LEFT JOIN lux_linear_connections c ON c.owner=d.owner AND c.workspace_id=d.workspace_id
    WHERE p.kind='project' AND p.owner=$1 AND ($2::uuid IS NULL OR p.id=$2) ORDER BY p.sequence DESC`,
      [store.owner, id ?? null],
    )
  ).rows as (Route & { id: string; name: string })[];
}
export async function issueRoute(store: PostgresStore, id: string) {
  const route = (await routes(store, id))[0];
  ensure(route, "Project not found.", 404);
  return route;
}
export async function issueSettings(store: PostgresStore) {
  const [c, sso, projects] = await Promise.all([
    connections(store),
    store.query(
      "SELECT required_since IS NOT NULL AS required FROM lux_workspace_sso WHERE owner=$1",
      [store.owner],
    ),
    routes(store),
  ]);
  return {
    projects,
    // Automatic filing has no signed-in person, so company sign-in stops it.
    automaticPaused: sso.rows[0]?.required === true,
    connected: {
      linear: c.linear?.name,
      jira: c.jira?.name,
      github: c.github.map((i) => i.name).join(", "),
    },
  };
}

async function privateDestination(store: PostgresStore, route: Destination) {
  if (route.tracker === "jira") {
    const { jira } = await connections(store);
    ensure(
      jira && jira.id === route.connection && jira.key === route.destination,
      "Reconnect Jira and choose the space again.",
      409,
    );
    await requirePrivateJira(jira.site, jira.key);
  }
}
export async function saveIssueRoute(
  store: PostgresStore,
  id: string,
  input: unknown,
) {
  const value = issueSettingsInput.parse(input);
  ensure(
    value.mode === "manual" ||
      value.tracker === "linear" ||
      value.tracker === "jira",
    "This tracker only supports manual creation.",
  );
  const project = await store.get("project", id);
  const selected = (
    await destinations(store, value.tracker, value.connection)
  ).find(
    (o) =>
      o.destination === value.destination && o.connection === value.connection,
  );
  ensure(
    selected,
    "Choose a private destination available to this workspace.",
    409,
  );
  if (selected.tracker === "github")
    ensure(
      issueAllowedIn(githubIssueRestriction(project), selected.label),
      "Choose this project's private repository for GitHub drafts.",
      409,
    );
  await privateDestination(store, selected);
  return store.transaction(async () => {
    await requireAccountNotDeleted(store);
    const current = await issueRoute(store, id);
    ensure(
      current.revision === value.revision,
      "Issue settings changed. Reload before saving.",
      409,
    );
    const actor = currentWorkspaceRequest()?.actor ?? store.owner;
    if (value.mode !== "manual")
      ensure(
        (await workspacePolicy(store)).exportRoles.includes("admin"),
        "Workspace policy blocks automatic issue creation.",
        403,
      );
    await store.query(
      `INSERT INTO lux_issue_routes(owner,project_id,actor,tracker,destination,label,connection,mode)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(owner,project_id) DO UPDATE SET actor=$3,tracker=$4,destination=$5,label=$6,connection=$7,mode=$8,revision=gen_random_uuid(),selected_at=clock_timestamp()`,
      [
        store.owner,
        id,
        actor,
        value.tracker,
        value.destination,
        selected.label,
        value.connection,
        value.mode,
      ],
    );
    const saved = await issueRoute(store, id);
    ensure(
      saved.active,
      "The connection changed. Choose the destination again.",
      409,
    );
    return saved;
  });
}

const joins = `LEFT JOIN lux_linear_links l ON l.owner=f.owner AND l.finding_id=f.id
  LEFT JOIN lux_jira_links j ON j.owner=f.owner AND j.finding_id=f.id
  LEFT JOIN lux_linear_creations a ON a.owner=f.owner AND a.finding_id=f.id
  LEFT JOIN lux_jira_creations b ON b.owner=f.owner AND b.finding_id=f.id`;
// Match isSecondCheck in fix-check.ts. A hosted report by itself is manual.
const confirmed = `(f.data->>'status'='confirmed' OR (f.data->>'status'='suspected'
  AND f.data ? 'verificationAutoAttemptedAt' AND EXISTS (
    SELECT FROM lux_records check_run WHERE check_run.owner=f.owner AND check_run.kind='run'
    AND COALESCE(check_run.data->'nativeCheck'->>'findingId',check_run.data->'fixCheck'->>'findingId')=f.id::text
    AND check_run.data->>'createdAt'<=f.data->>'verificationAutoAttemptedAt'
    AND check_run.data->>'state'='completed' AND check_run.data->>'uncertainWrite' IS DISTINCT FROM 'true'
    AND check_run.data#>>'{fixResult,status}'='still_failing')))`;
const eligible = `f.data->>'duplicateOf' IS NULL AND f.data->>'regressionOf' IS NULL
  AND f.data->>'notABugReason' IS NULL AND NOT ${findingIsFixedSql} AND f.data->>'closeReason' IS NULL
  AND l.owner IS NULL AND j.owner IS NULL AND a.owner IS NULL AND b.owner IS NULL`;

export async function projectIssues(store: PostgresStore, id: string) {
  const recent = store.query(
    `WITH recent AS MATERIALIZED (
      SELECT f.id,f.sequence,f.data->>'code' AS code,f.data->>'severity' AS severity,
        l.issue_identifier AS linear,j.issue_key AS jira,(${eligible}) AS available,${confirmed} AS confirmed
      FROM lux_records f ${joins} WHERE f.owner=$1 AND f.kind='finding' AND f.data->>'projectId'=$2
        AND f.data->>'status' IN ('confirmed','suspected') AND f.data->>'duplicateOf' IS NULL
        AND f.data->>'createdAt'>=to_char(now() AT TIME ZONE 'UTC'-interval '30 days','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
    )
    SELECT *, count(*) FILTER (WHERE available AND confirmed) OVER ()::int AS total,
      count(*) FILTER (WHERE available AND confirmed AND severity IN ('critical','high')) OVER ()::int AS high
    FROM recent ORDER BY available DESC,confirmed DESC,sequence DESC LIMIT 50`,
    [store.owner, id],
  );
  const [route, { rows }] = await Promise.all([issueRoute(store, id), recent]);
  const findings = rows.map(
    ({ id, code, severity, linear, jira, confirmed }) => ({
      confirmed: confirmed as boolean,
      id: id as string,
      code: code as string,
      severity: severity as string,
      linear: linear as string | null,
      jira: jira as string | null,
    }),
  );
  const sample = rows[0]?.available
    ? await store.get("finding", findings[0]!.id)
    : undefined;
  const [linear, jira, github] = sample
    ? await Promise.all([
        contents(store, sample, "linear"),
        contents(store, sample, "jira"),
        contents(store, sample, "github"),
      ])
    : [];
  return {
    route,
    findings,
    examples: sample ? { linear, jira, github } : undefined,
    volume: {
      high: Number(rows[0]?.high ?? 0),
      all: Number(rows[0]?.total ?? 0),
    },
  };
}

// Free text, evidence, source paths, team notes and reproduction data stay
// inside Lux. The same values are displayed, approved, and sent.
async function contents(store: PostgresStore, f: Finding, tracker: Tracker) {
  ensure(
    ["critical", "high", "medium", "low"].includes(f.severity),
    "Invalid finding severity.",
  );
  const links =
    tracker === "github"
      ? await messageLinks(appOrigin(), "github")
      : await messageLinks(
          appOrigin(),
          tracker === "jira" ? "jira" : "linear",
          store,
          [f.id],
        );
  const sourceUrl = links.url("finding", f.id);
  const code = f.code && findingCodePattern.test(f.code) ? f.code : f.id;
  const title = `Lux finding ${code}`;
  const severity = `Severity: ${f.severity}`;
  const jira =
    tracker === "jira"
      ? ((
          await store.query(
            "SELECT issue_type_id AS \"issueTypeId\", 'lux' AS label FROM lux_jira_connections WHERE owner=$1",
            [store.owner],
          )
        ).rows[0] as { issueTypeId: string; label: string } | undefined)
      : undefined;
  return {
    ...(jira ? { jira } : {}),
    title,
    sourceUrl,
    body:
      tracker === "jira"
        ? severity
        : `${severity}\n\n[View finding in Lux](${sourceUrl})`,
  };
}
export async function previewIssue(
  store: PostgresStore,
  id: string,
  findingId: string,
) {
  const [route, f, { rows }] = await allSettled([
    issueRoute(store, id),
    store.get("finding", findingId),
    store.query(
      `SELECT ${findingIsFixedSql} AS fixed,${confirmed} AS confirmed,l.issue_identifier AS linear,l.issue_url AS "linearUrl",j.issue_key AS jira,j.issue_url AS "jiraUrl",
    a.team_id AS "pendingTeam",b.project_key AS "pendingSpace",b.site_url AS "pendingSite",d.state AS delivery,
    d.skipped_for='sso' AND EXISTS(SELECT FROM lux_workspace_sso WHERE owner=f.owner AND required_since IS NOT NULL) AS "skippedForSso"
    FROM lux_records f ${joins} LEFT JOIN lux_issue_deliveries d ON d.owner=f.owner AND d.finding_id=f.id
    WHERE f.kind='finding' AND f.owner=$1 AND f.id=$2`,
      [store.owner, findingId],
    ),
  ]);
  ensure(f.projectId === id, "Finding not found.", 404);
  ensure(
    ["confirmed", "suspected"].includes(f.status) &&
      !f.duplicateOf &&
      !f.regressionOf &&
      !f.notABugReason &&
      !f.closeReason,
    "Choose an open finding.",
    409,
  );
  const row = rows[0];
  ensure(row, "Finding not found.", 404);
  ensure(!row.fixed, "Choose an open finding.", 409);
  const link = row.linear
    ? { tracker: "linear", key: String(row.linear), url: String(row.linearUrl) }
    : row.jira
      ? { tracker: "jira", key: String(row.jira), url: String(row.jiraUrl) }
      : null;
  const issue = await contents(store, f, route.tracker);
  const preview = digest(
    JSON.stringify([store.owner, id, f.id, route.revision, issue]),
  );
  return {
    route,
    issue,
    confirmed: row.confirmed as boolean,
    preview,
    link,
    pending: !link && !!(row.pendingTeam || row.pendingSpace),
    delivery: row.delivery as string | null,
    skippedForSso: row.skippedForSso === true,
  };
}

const clearInput = z.enum(["linear", "jira"]).optional();
type Request = { state: string; stamp: string; settled: boolean };
// The unconfirmed requests of a finding. A new one may still be on its way, or
// not yet in the tracker's search, so an empty search says nothing about it.
async function unconfirmedRequests(store: PostgresStore, findingId: string) {
  const { rows } = await store.query(
    ["linear", "jira"]
      .map(
        (tracker) =>
          `SELECT '${tracker}' AS tracker,state,created_at::text AS stamp,
             created_at<clock_timestamp()-interval '1 minute' AS settled
           FROM lux_${tracker}_creations WHERE owner=$1 AND finding_id=$2`,
      )
      .join(" UNION ALL "),
    [store.owner, findingId],
  );
  return Object.fromEntries(rows.map((row) => [row.tracker, row])) as {
    linear?: Request;
    jira?: Request;
  };
}
// Forgets one request that no tracker knows. Sends nothing, and keeps automatic
// filing from sending this finding again.
async function clearRequest(
  store: PostgresStore,
  projectId: string,
  findingId: string,
  revision: string,
  tracker: "linear" | "jira",
  request: Request,
  validate: () => Promise<void>,
) {
  return store.transaction(async () => {
    await requireAccountNotDeleted(store);
    await validate();
    const { link } = await previewIssue(store, projectId, findingId);
    if (link) return link;
    // Only the request that was looked for, not one sent since.
    const { rowCount } = await store.query(
      `DELETE FROM lux_${tracker}_creations
       WHERE owner=$1 AND finding_id=$2 AND state=$3 AND created_at=$4::timestamptz`,
      [store.owner, findingId, request.state, request.stamp],
    );
    ensure(rowCount, "Preview this finding again before continuing.", 409);
    await store.query(
      `INSERT INTO lux_issue_deliveries(owner,finding_id,project_id,revision,state)
       VALUES($1,$2,$3,$4,'cleared')
       ON CONFLICT(owner,finding_id) DO UPDATE SET state='cleared',skipped_for=NULL`,
      [store.owner, findingId, projectId, revision],
    );
    const actor = currentWorkspaceRequest()?.actor ?? store.owner;
    await store.query(
      `INSERT INTO lux_finding_activity(owner,id,finding_id,actor_user_id,kind,from_value,to_value,reason)
       VALUES($1,gen_random_uuid(),$2,$3,'issue_request_cleared',$4::jsonb,'null'::jsonb,NULL)`,
      [
        store.owner,
        findingId,
        actor.replace(/^clerk:/, ""),
        JSON.stringify(tracker),
      ],
    );
    if (store.owner.startsWith("workspace:"))
      await recordWorkspaceAudit(store, {
        actor,
        action: "issue.request_cleared",
        resourceId: findingId,
      });
    return { cleared: tracker };
  });
}

export async function runIssueAction(
  store: PostgresStore,
  id: string,
  input: unknown,
  authorize?: (confirmed: boolean) => Promise<void>,
  // Rechecks queue membership before each provider write or saved link.
  checkMember?: () => Promise<void>,
  // Someone in this workspace, not a member of its findings queue only.
  ownWorkspace = false,
) {
  const action = issueActionInput
    .extend({ ...jiraRecoveryInput.shape, clear: clearInput })
    .parse(input);
  const { route, issue, link, preview, pending, confirmed } =
    await previewIssue(store, id, action.findingId);
  ensure(
    route.revision && route.active && preview === action.preview,
    "Preview this finding again before continuing.",
    409,
  );
  ensure(
    !action.jiraKey || (!authorize && route.tracker === "jira" && pending),
    "Only a pending Jira request can be linked in the dashboard.",
    409,
  );
  if (action.clear) {
    ensure(
      !authorize && !action.issueId && !action.jiraKey,
      "Clear a request in the dashboard.",
      403,
    );
    if (link) return link;
    ensure(pending, "Preview this finding again before continuing.", 409);
  }
  const validate = async () => {
    await requireWorkspaceGrant(store);
    await checkMember?.();
    const latest = await previewIssue(store, id, action.findingId);
    await authorize?.(latest.confirmed);
    ensure(
      latest.preview === preview && latest.route.active,
      "Preview this finding again before continuing.",
      409,
    );
  };
  const payload = {
    ...issue,
    revision: route.revision,
    validate,
    dashboard: !authorize,
    pending,
  };
  const pendingTeam =
    pending && !authorize
      ? await pendingLinearTeam(store, action.findingId)
      : undefined;
  if (pending && !authorize && !action.issueId && !action.jiraKey) {
    // The project may have changed trackers or teams since a request was sent,
    // and older shortcuts could send one to each tracker. Look for the issue
    // where each request was sent, without sending anything again.
    const requests = await unconfirmedRequests(store, action.findingId);
    const { jira, linear } = requests;
    ensure(
      !action.clear || requests[action.clear],
      "Preview this finding again before continuing.",
      409,
    );
    const moved = pendingTeam && pendingTeam !== route.destination;
    const elsewhere =
      route.tracker === "jira"
        ? linear
        : route.tracker !== "linear" || jira || moved;
    if (elsewhere || jira || pendingTeam || action.clear) {
      const jiraText =
        route.tracker === "jira" ? jiraUnconfirmed : jiraUnconfirmedElsewhere;
      const findLinear = () =>
        findSentLinearIssue(store, action.findingId, payload);
      const findJira = async () => {
        await privateDestination(store, route);
        const jiraKey = await findSentJiraIssue(
          store,
          action.findingId,
          jiraText,
        );
        if (!jiraKey) return null;
        // Linking by key checks the issue again and never sends one.
        const input = { jiraKey };
        return () =>
          createJiraIssue(store, action.findingId, input, validate, payload);
      };
      const finds = [
        ...(linear ? [findLinear] : []),
        ...(jira ? [findJira] : []),
      ];
      // The project's tracker comes first. Every tracker must answer before
      // anything is linked: one link closes the way to the other issue.
      if (route.tracker === "jira") finds.reverse();
      const found = [];
      let leftTeam = false;
      try {
        for (const find of finds) found.push(await find());
        // Someone may have moved it to a team this project can't use. It still
        // exists, so its request stays, and nobody is told where it is.
        if (linear && found.every((value) => value === null))
          leftTeam = await sentIssueLeftTeam(store, action.findingId);
      } catch (error) {
        // Someone else may have linked or cleared it in the meantime.
        const latest = await previewIssue(store, id, action.findingId);
        if (latest.link) return latest.link;
        ensure(
          latest.pending,
          "Preview this finding again before continuing.",
          409,
        );
        throw error;
      }
      const link = found.find((value) => value !== null);
      if (link) return link();
      const named =
        jira && (!linear || route.tracker === "jira") ? "jira" : "linear";
      const cleared = action.clear && requests[action.clear];
      if (action.clear && cleared?.settled && !leftTeam)
        return clearRequest(
          store,
          id,
          action.findingId,
          route.revision,
          action.clear,
          cleared,
          validate,
        );
      const message =
        named === "jira"
          ? jiraText
          : route.tracker === "linear" && !(moved && ownWorkspace)
            ? askQueueOwner
            : linkFromLinear;
      throw requests[named]?.settled && !leftTeam
        ? new IssueNotFound(message, named)
        : new UserError(message, 409);
    }
  }
  if (route.tracker === "github") {
    ensure(
      !pending && !link && !action.issueId && !authorize,
      "This finding cannot be drafted.",
      409,
    );
    ensure(
      (await destinations(store, "github", route.connection)).some(
        (d) =>
          d.destination === route.destination &&
          d.connection === route.connection &&
          d.label === route.label,
      ),
      "Select a private GitHub repository again.",
      409,
    );
    const latest = await previewIssue(store, id, action.findingId);
    ensure(
      latest.preview === preview &&
        latest.route.active &&
        !latest.pending &&
        !latest.link,
      "Review this finding again.",
      409,
    );
    const restriction = githubIssueRestriction(
      await store.get("project", id),
      await store.get("finding", action.findingId),
    );
    ensure(issueAllowedIn(restriction, route.label), privateIssueMessage, 409);
    return {
      draft: githubIssueDraft({ ...issue, ...restriction }, route.label).url,
    };
  }
  ensure(
    route.tracker === "linear" || route.tracker === "jira",
    "This project has no connected issue writer.",
    409,
  );
  ensure(
    !action.issueId || route.tracker === "linear",
    "Only Linear supports linking an existing issue.",
    409,
  );
  await authorize?.(confirmed);
  if (link) {
    ensure(
      link.tracker === route.tracker,
      "This finding already has a linked issue.",
      409,
    );
    if (!action.issueId) return link;
  }
  if (route.tracker === "jira") {
    await privateDestination(store, route);
    return createJiraIssue(
      store,
      action.findingId,
      { jiraKey: action.jiraKey },
      validate,
      payload,
    );
  }
  if (action.issueId) {
    const teams = (await destinations(store, "linear")).filter(
      (t) => t.connection === route.connection,
    );
    ensure(
      teams.some((t) => t.destination === route.destination),
      "Choose a private Linear team.",
      409,
    );
    return linkLinearIssue(
      store,
      action.findingId,
      { issueId: action.issueId },
      teams
        .map((t) => t.destination)
        .filter(
          (team) =>
            team === route.destination ||
            (ownWorkspace && team === pendingTeam),
        ),
      undefined,
      payload,
    );
  }
  return createLinearIssue(
    store,
    action.findingId,
    { teamId: route.destination },
    route.destination,
    undefined,
    payload,
  );
}
