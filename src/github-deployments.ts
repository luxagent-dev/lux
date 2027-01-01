import {
  DEPLOY_FIX_CHECK_LIMIT,
  deployCandidates,
  latestStatus,
} from "./deployment-fixes.ts";
import { verifyMergedPull, checkFixesAfterDeploy } from "./fix-request.ts";
import { notifyPull } from "./outcome-github.ts";
import {
  ConnectionRestart,
  fixSettingsProject,
  connectionState,
  githubRestartPage,
} from "./integration-workspace.ts";
import { githubLimit } from "./github-limit.ts";
import {
  isCustomerOperation,
  requireAccountNotDeleted,
  withCustomerOperation,
  withInternalCleanup,
} from "./account-status.ts";
import {
  createHmac,
  createSign,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import * as z from "zod";
import { appOrigin } from "./agent-oauth.ts";
import {
  AutomationLookupError,
  requireAutomationAuthority,
  runFollowUpBatch,
} from "./automation-grants.ts";
import {
  ensure,
  runScope,
  scopeOverlap,
  ScopeConflictError,
  UserError,
} from "./domain.ts";
import {
  admissionTransaction,
  defaultInvestigation,
} from "./repository-admission.ts";
import { projectRepository } from "./repository-address.ts";
import { MAX_RUN_WAIT_MS } from "./run-limits.ts";
import { logFailure } from "./observability.ts";
import { enqueue } from "./hosted-runs.ts";
import { database, PostgresStore } from "./postgres.ts";
import {
  loseInstallationAccess,
  privateRepositoriesEnabled,
  restoreRepositoryAccess,
} from "./private-repositories.ts";
import { seal, unseal } from "./secrets.ts";
import { eachOwnerTogether } from "./settled.ts";
import { deploymentRuleSchema } from "./deployment-inputs.ts";
import {
  receivePreviewDeployment,
  requirePreviewAgent,
} from "./preview-checks.ts";

const id = z.coerce.number().int().positive().safe();
const eventInput = z.object({
  installation: z.object({ id }),
  repository: z.object({
    id,
    full_name: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
  }),
  deployment: z.object({
    id,
    environment: z.string(),
    sha: z.string().optional(),
    created_at: z.string().optional(),
  }),
  deployment_status: z.object({
    id,
    state: z.string(),
    created_at: z.string().optional(),
    environment_url: z.string().nullish(),
    target_url: z.string().nullish(),
  }),
});

function setting(name: string) {
  const value = process.env[name];
  ensure(value, `${name} is required for GitHub deployments.`, 503);
  return value;
}

function configured() {
  return [
    "GITHUB_APP_SLUG",
    "GITHUB_APP_ID",
    "GITHUB_APP_CLIENT_ID",
    "GITHUB_APP_CLIENT_SECRET",
    "GITHUB_APP_PRIVATE_KEY",
    "GITHUB_APP_WEBHOOK_SECRET",
  ].every((name) => Boolean(process.env[name]));
}

export function privateRepositoriesAvailable() {
  return configured() && privateRepositoriesEnabled();
}

export function githubJwt() {
  const now = Math.floor(Date.now() / 1000);
  const body = `${Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url")}.${Buffer.from(JSON.stringify({ iat: now - 60, exp: now + 540, iss: setting("GITHUB_APP_ID") })).toString("base64url")}`;
  const signature = createSign("RSA-SHA256")
    .update(body)
    .sign(setting("GITHUB_APP_PRIVATE_KEY").replace(/\\n/g, "\n"), "base64url");
  return `${body}.${signature}`;
}

const login = z.object({ login: z.string() });
const sha = z.object({ sha: z.string() });
const pull = z.object({
  id: id.optional(),
  node_id: z.string().min(1).optional(),
  number: z.number(),
  title: z.string(),
  state: z.string(),
  draft: z.boolean().optional(),
  merged: z.boolean().optional(),
  merge_commit_sha: z.string().nullish(),
  merged_at: z.iso.datetime({ offset: true }).nullish(),
  body: z.string().nullish(),
  html_url: z.string(),
  created_at: z.string(),
  comments: z.number().optional(),
  commits: z.number().int().nonnegative().optional(),
  requested_reviewers: z.array(login).optional(),
  requested_teams: z.array(z.object({ slug: z.string() })).optional(),
  changed_files: z.number().int().nonnegative().optional(),
  additions: z.number().int().nonnegative().optional(),
  deletions: z.number().int().nonnegative().optional(),
  mergeable: z.boolean().nullish(),
  mergeable_state: z.string().optional(),
  user: login,
  head: z.object({ ref: z.string().optional(), sha: z.string() }),
  base: z.object({
    ref: z.string(),
    repo: z.object({ full_name: z.string() }),
  }),
});
/** GitHub REST responses Lux reads. Parse every response before use. */
export const gh = {
  branchRules: z.array(z.object({ type: z.string() })),
  contributor: z.object({
    id: z.number().int().positive().safe(),
    login: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/),
    type: z.literal("User"),
  }),
  account: z.object({ id: z.number() }),
  user: login,
  installations: z.object({
    installations: z.array(
      z.object({
        id: z.number(),
        permissions: z.record(z.string(), z.string()).optional(),
      }),
    ),
  }),
  installation: z.object({
    account: login,
    suspended_at: z.string().nullable(),
  }),
  installationRepositories: z.object({
    total_count: z.number(),
    repositories: z.array(
      z.object({
        id: z.number(),
        full_name: z.string(),
        private: z.boolean().optional(),
      }),
    ),
  }),
  repositoryId: z.object({ id: z.number(), full_name: z.string() }),
  repository: z.object({
    id: id.optional(),
    full_name: z.string().optional(),
    default_branch: z.string(),
    private: z.boolean().optional(),
    archived: z.boolean().optional(),
    disabled: z.boolean().optional(),
    allow_squash_merge: z.boolean().optional(),
    permissions: z.object({ push: z.boolean().optional() }).optional(),
  }),
  pull,
  pulls: z.array(pull),
  publishedPull: z.object({
    id: id.optional(),
    number: z.number(),
    html_url: z.string(),
    draft: z.boolean().optional(),
    head: sha,
  }),
  ref: z.object({ object: sha }),
  matchingRefs: z.array(z.object({ ref: z.string(), object: sha })),
  commit: z.object({ tree: sha }),
  sha,
  installationToken: z.object({ token: z.string().min(1) }),
  checkRuns: z.object({
    total_count: z.number(),
    check_runs: z.array(
      z.object({
        name: z.string().optional(),
        status: z.string(),
        conclusion: z.string().nullable(),
      }),
    ),
  }),
  status: z.object({
    total_count: z.number(),
    state: z.string(),
    statuses: z
      .array(z.object({ context: z.string(), state: z.string() }))
      .optional(),
  }),
  comments: z.array(
    z.object({
      id: z.number().optional(),
      body: z.string().nullish(),
      user: login,
    }),
  ),
  savedComment: z.object({ id: z.number(), html_url: z.string() }),
  commitPulls: z.array(
    z.object({
      number: z.number(),
      title: z.string(),
      state: z.string(),
      body: z.string().nullish(),
      // A deleted fork has no repository.
      head: z.object({
        sha: z.string(),
        repo: z.object({ id: z.number() }).nullable(),
      }),
      base: z.object({ repo: z.object({ id: z.number() }) }),
    }),
  ),
  pullFiles: z.array(
    z.object({
      filename: z.string(),
      status: z.string(),
      additions: z.number(),
      deletions: z.number(),
      patch: z.string().optional(),
    }),
  ),
  permission: z.object({ permission: z.string() }),
  merge: z.object({ merged: z.boolean(), sha: z.string().optional() }),
  deploymentRevision: z.object({ sha: z.string(), created_at: z.string() }),
  comparison: z.object({ status: z.string() }),
};

export async function github<T>(
  schema: z.ZodType<T>,
  path: string,
  token?: string, // Public data can be read without one.
  init?: Omit<RequestInit, "headers"> & { headers?: Record<string, string> },
): Promise<T> {
  const response = await fetch(`https://api.github.com${path}`, {
    ...init,
    headers: {
      Accept: "application/vnd.github+json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      "X-GitHub-Api-Version": "2022-11-28",
      ...init?.headers,
    },
    signal: AbortSignal.any([
      AbortSignal.timeout(12000),
      ...(init?.signal ? [init.signal] : []),
    ]),
  });
  if (
    !response.ok &&
    init?.method === "PUT" &&
    /\/pulls\/\d+\/merge$/.test(path) &&
    [403, 405, 409, 422].includes(response.status)
  )
    ensure(
      false,
      "GitHub blocked the merge. Check repository access, required reviews, branch rules, or the merge queue on GitHub.",
      409,
    );
  const limit = [403, 429].includes(response.status)
    ? githubLimit(response, await response.text())
    : undefined;
  ensure(!limit, limit ?? "", 429);
  ensure(
    response.ok,
    response.status === 404
      ? "GitHub installation or repository is unavailable."
      : response.status === 401
        ? "Reconnect GitHub in Settings."
        : response.status === 403
          ? "GitHub refused access. Check what Lux may use in your GitHub settings."
          : "GitHub could not verify this connection.",
    [401, 403, 404].includes(response.status) ? 409 : 502,
  );
  const parsed = schema.safeParse(await response.json());
  ensure(parsed.success, "GitHub returned an unexpected response.", 502);
  return parsed.data;
}

export type GithubRequest = (
  path: string,
  method?: string,
  body?: unknown,
) => Promise<unknown>;
export function githubClient(
  token: string,
  signal?: AbortSignal,
): GithubRequest {
  return (path, method = "GET", body) =>
    github(z.unknown(), path, token, {
      method,
      signal,
      ...(body
        ? {
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }
        : {}),
    });
}

const userToken = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(),
  expires_in: z.number().positive().optional(),
});

async function exchangeUserToken(
  body: Record<string, string>,
  signal?: AbortSignal,
) {
  const response = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({
      client_id: setting("GITHUB_APP_CLIENT_ID"),
      client_secret: setting("GITHUB_APP_CLIENT_SECRET"),
      ...body,
    }),
    signal: AbortSignal.any([
      AbortSignal.timeout(12000),
      ...(signal ? [signal] : []),
    ]),
  });
  ensure(response.ok, "GitHub could not confirm your account.", 502);
  const token = userToken.safeParse(await response.json());
  ensure(token.success, "GitHub did not authorize this connection.", 403);
  ensure(
    !token.data.expires_in || token.data.refresh_token,
    "GitHub did not provide a refresh token.",
    502,
  );
  return token.data;
}

export async function userAccessToken(
  store: PostgresStore,
  installationId: number,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const read = async () => {
    const row = (
      await store.query(
        "SELECT access_box,refresh_box,expires_at FROM lux_github_installations WHERE owner=$1 AND installation_id=$2",
        [store.owner, installationId],
      )
    ).rows[0];
    ensure(row, "Connect this GitHub installation first.", 403);
    const fresh =
      !row.expires_at ||
      new Date(row.expires_at).getTime() > Date.now() + 60000;
    return {
      row,
      token: fresh
        ? unseal(
            row.access_box,
            `${store.owner}:${installationId}:github:access`,
          )
        : undefined,
    };
  };
  // Most reads find a current token. Only a refresh takes a lock, and it is the
  // token's own, so the account doesn't wait for GitHub.
  const [, current] = await Promise.all([
    requireAccountNotDeleted(store),
    read(),
  ]);
  if (current.token) return current.token;
  const name = `github-token:${store.owner}:${installationId}`;
  // Access can end while this waits for its turn or for the answer, so check it
  // again each time. Only the save itself isn't a change a person made.
  const allowed = isCustomerOperation()
    ? () => withCustomerOperation(() => requireAccountNotDeleted(store))
    : () => requireAccountNotDeleted(store);
  const refresh = async () => {
    await allowed();
    // Another request may have refreshed the token while this one waited.
    const { row, token: refreshed } = await read();
    if (refreshed) return refreshed;
    ensure(row.refresh_box, "Reconnect GitHub in Settings.", 409);
    let token;
    try {
      token = await exchangeUserToken(
        {
          grant_type: "refresh_token",
          refresh_token: unseal(
            row.refresh_box,
            `${store.owner}:${installationId}:github:refresh`,
          ),
        },
        signal,
      );
    } catch (cause) {
      const latest = await read();
      if (latest.row.refresh_box !== row.refresh_box && latest.token)
        return latest.token;
      throw new UserError("Reconnect GitHub in Settings.", 409, { cause });
    }
    // Someone may have connected GitHub again meanwhile. Keep their token.
    const saved = await store.query(
      "UPDATE lux_github_installations SET access_box=$3,refresh_box=$4,expires_at=$5 WHERE owner=$1 AND installation_id=$2 AND refresh_box=$6 AND NOT EXISTS(SELECT FROM lux_openai_keys WHERE owner=$1 AND deleted_at IS NOT NULL)",
      [
        store.owner,
        installationId,
        seal(
          token.access_token,
          `${store.owner}:${installationId}:github:access`,
        ),
        token.refresh_token
          ? seal(
              token.refresh_token,
              `${store.owner}:${installationId}:github:refresh`,
            )
          : null,
        token.expires_in
          ? new Date(Date.now() + token.expires_in * 1000)
          : null,
        row.refresh_box,
      ],
    );
    if (saved.rowCount) return token.access_token;
    const latest = await read();
    await allowed();
    ensure(latest.token, "Reconnect GitHub in Settings.", 409);
    return latest.token;
  };
  const token = await withInternalCleanup(() =>
    store.withOwnLock(name, refresh),
  );
  // The old token no longer works, so the new one is saved even for someone who
  // lost access meanwhile. They don't get it.
  await allowed();
  return token;
}

/**
 * A token that acts as the Lux app instead of a person, for one repository.
 * It ignores what the person may do there, so check that first. GitHub ends it
 * after an hour; use it for one operation and never save it.
 */
export async function installationAccessToken(
  installationId: number,
  repository: string,
  permissions: Record<string, "read" | "write">,
  signal?: AbortSignal,
) {
  const { token } = await github(
    gh.installationToken,
    `/app/installations/${installationId}/access_tokens`,
    githubJwt(),
    {
      method: "POST",
      signal,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        repositories: [repository.split("/")[1]],
        permissions,
      }),
    },
  );
  return token;
}

export function installationStart(
  owner: string,
  agentId: string | undefined,
  actor: string,
  returnTo?: string,
  restart?: z.infer<typeof githubRestartPage>,
) {
  ensure(configured(), "GitHub deployment connection is unavailable.", 503);
  if (agentId) agentId = z.string().uuid().parse(agentId);
  if (restart) restart = githubRestartPage.parse(restart);
  const state = connectionState("github", owner, actor, {
    returnTo,
    agentId,
    restart,
  });
  const cookie = seal(
    JSON.stringify({
      owner,
      actor,
      state,
      agentId,
      expires: Date.now() + 600000,
    }),
    "github-install-state",
  );
  return {
    cookie,
    url: `https://github.com/apps/${encodeURIComponent(setting("GITHUB_APP_SLUG"))}/installations/new?state=${state}`,
  };
}

export function installationState(
  cookie: string | undefined,
  owner: string,
  state: string | null,
  actor: string,
) {
  if (!cookie) throw new ConnectionRestart();
  let parsed: unknown;
  try {
    parsed = JSON.parse(unseal(cookie, "github-install-state"));
  } catch {
    throw new UserError("GitHub connection expired. Try again.", 400);
  }
  const value = z
    .object({
      owner: z.string(),
      actor: z.string().optional(),
      state: z.string(),
      agentId: z.string().uuid().optional(),
      expires: z.number(),
      installationId: id.optional(),
    })
    .safeParse(parsed);
  ensure(value.success, "GitHub connection expired. Try again.", 400);
  if (
    value.data.state !== state ||
    value.data.expires <= Date.now() ||
    value.data.actor !== actor
  )
    throw new ConnectionRestart();
  ensure(
    value.data.owner === owner,
    "GitHub connection expired. Try again.",
    400,
  );
  return value.data;
}

export function installationAuthorization(
  cookie: string | undefined,
  owner: string,
  state: string | null,
  installationId: unknown,
  actor: string,
) {
  const current = installationState(cookie, owner, state, actor);
  const selected = id.parse(installationId);
  const nextCookie = seal(
    JSON.stringify({ ...current, installationId: selected }),
    "github-install-state",
  );
  const url = new URL("https://github.com/login/oauth/authorize");
  url.search = new URLSearchParams({
    client_id: setting("GITHUB_APP_CLIENT_ID"),
    state: current.state,
    redirect_uri: `${appOrigin()}/api/integrations/github/callback`,
  }).toString();
  return { cookie: nextCookie, url: url.toString() };
}

export async function finishInstallation(
  store: PostgresStore,
  cookie: string | undefined,
  state: string | null,
  code: string | null,
  // The signed-in person, who can be a member of a company workspace.
  actor: string,
) {
  await requireAccountNotDeleted(store);
  const selected = installationState(cookie, store.owner, state, actor);
  ensure(
    selected.installationId && code,
    "GitHub connection expired. Try again.",
    400,
  );
  const token = await exchangeUserToken({
    code,
    redirect_uri: `${appOrigin()}/api/integrations/github/callback`,
  });
  // Ask together, but say first when this person can't use the installation.
  const user = github(gh.account, "/user", token.access_token);
  const connected = github(
    gh.installation,
    `/app/installations/${selected.installationId}`,
    githubJwt(),
  );
  for (const answer of [user, connected]) answer.catch(() => {});
  let authorized = false;
  for (let page = 1; page <= 10; page++) {
    const result = await github(
      gh.installations,
      `/user/installations?per_page=100&page=${page}`,
      token.access_token,
    );
    if (
      result.installations.some((item) => item.id === selected.installationId)
    ) {
      authorized = true;
      break;
    }
    if (result.installations.length < 100) break;
  }
  ensure(authorized, "Your GitHub account cannot use this installation.", 403);
  const { id: githubUserId } = await user;
  const installation = await connected;
  ensure(
    !installation.suspended_at,
    "This GitHub installation is suspended.",
    409,
  );
  await store.transaction(async () => {
    await requireAccountNotDeleted(store);
    await store.query(
      `INSERT INTO lux_github_installations(owner,installation_id,account_login,github_user_id,access_box,refresh_box,expires_at,connected_by)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8)
     ON CONFLICT(owner,installation_id) DO UPDATE SET account_login=EXCLUDED.account_login,
       github_user_id=EXCLUDED.github_user_id,access_box=EXCLUDED.access_box,
       refresh_box=EXCLUDED.refresh_box,expires_at=EXCLUDED.expires_at,connected_by=EXCLUDED.connected_by`,
      [
        store.owner,
        selected.installationId,
        installation.account.login,
        githubUserId,
        seal(
          token.access_token,
          `${store.owner}:${selected.installationId}:github:access`,
        ),
        token.refresh_token
          ? seal(
              token.refresh_token,
              `${store.owner}:${selected.installationId}:github:refresh`,
            )
          : null,
        token.expires_in
          ? new Date(Date.now() + token.expires_in * 1000)
          : null,
        actor,
      ],
    );
  });
  await restoreRepositoryAccess(store, selected.installationId).catch((error) =>
    logFailure("Private repositories were not checked again", error, {
      owner: store.owner,
    }),
  );
  return selected.agentId;
}

export async function deploymentSettings(store: PostgresStore) {
  const [installations, rules] = await Promise.all([
    store.query(
      "SELECT installation_id,account_login FROM lux_github_installations WHERE owner=$1 ORDER BY account_login",
      [store.owner],
    ),
    store.query(
      "SELECT id,installation_id,repository_id,repository_name,environment,agent_id,enabled,max_runs_per_day,last_run_id,last_result,created_at FROM lux_deployment_rules WHERE owner=$1 ORDER BY created_at DESC",
      [store.owner],
    ),
  ]);
  return {
    configured: configured(),
    privateRepositories: privateRepositoriesAvailable(),
    installations: installations.rows.map((item) => ({
      ...item,
      installation_id: id.parse(item.installation_id),
    })),
    rules: rules.rows,
  };
}

export async function installationRepositories(
  store: PostgresStore,
  installationId: number,
  page: number,
) {
  const token = await userAccessToken(store, installationId);
  return installationRepositoryPage(token, installationId, page);
}

const readRepositoryPage = (
  token: string,
  installationId: number,
  page: number,
) =>
  github(
    gh.installationRepositories,
    `/user/installations/${installationId}/repositories?per_page=100&page=${page}`,
    token,
  );

/** Looks for one repository in an installation, on at most 100 pages. The first
 * page says how many there are, so the others are asked for a few at a time. */
export async function installationHasRepository(
  token: string,
  installationId: number,
  repository: string,
) {
  const name = repository.toLowerCase();
  for (let page = 1, last = 1; page <= last;) {
    const size = page === 1 ? 1 : Math.min(8, last - page + 1);
    const pages = Array.from({ length: size }, (_, index) =>
      readRepositoryPage(token, installationId, page + index),
    );
    // A page that fails doesn't matter when an earlier one has the repository.
    for (const pending of pages) pending.catch(() => {});
    for (const pending of pages) {
      const result = await pending;
      if (
        result.repositories.some(
          (item) => item.full_name.toLowerCase() === name,
        )
      )
        return true;
      last = Math.min(100, Math.ceil(result.total_count / 100));
    }
    page += size;
  }
  return false;
}

async function installationRepositoryPage(
  token: string,
  installationId: number,
  page: number,
) {
  const result = await readRepositoryPage(token, installationId, page);
  return {
    repositories: result.repositories.map((repository) => ({
      id: repository.id,
      full_name: repository.full_name,
      ...(repository.private === undefined
        ? {}
        : { private: repository.private }),
    })),
    hasMore: page * 100 < result.total_count,
  };
}

export async function saveDeploymentRule(store: PostgresStore, input: unknown) {
  const data = deploymentRuleSchema.parse(input);
  const agent = await store.get("agent", data.agentId);
  requireAutomationAuthority(store, agent.automationId);
  ensure(
    agent.maxCostCents && agent.maxCostCents > 0,
    "Set a cost limit on this agent first.",
    409,
  );
  const test = await store.query(
    "SELECT 1 FROM lux_tests WHERE owner=$1 AND project_id=$2",
    [store.owner, agent.projectId],
  );
  ensure(!test.rowCount, "Use a saved project agent for deployment runs.", 409);
  if (data.environment === "preview") requirePreviewAgent(agent);
  const repository = await github(
    gh.repositoryId,
    `/repos/${data.repositoryName}`,
    await userAccessToken(store, data.installationId),
  );
  ensure(
    repository.id === data.repositoryId &&
      repository.full_name.toLowerCase() === data.repositoryName.toLowerCase(),
    "Choose a repository from this installation.",
    400,
  );
  return store.transaction(async () => {
    await requireAccountNotDeleted(store);
    const selected = await store.get("agent", data.agentId);
    requireAutomationAuthority(store, selected.automationId);
    const existing = await store.query(
      "SELECT 1 FROM lux_deployment_rules WHERE owner=$1 AND repository_id=$2 AND environment=$3",
      [store.owner, data.repositoryId, data.environment],
    );
    if (!existing.rowCount) {
      const count = await store.query(
        "SELECT count(*)::int AS count FROM lux_deployment_rules WHERE owner=$1",
        [store.owner],
      );
      ensure(
        count.rows[0].count < 20,
        "Remove a deployment rule before adding another.",
        409,
      );
    }
    const saved = await store.query(
      `INSERT INTO lux_deployment_rules(id,owner,installation_id,repository_id,repository_name,agent_id,enabled,max_runs_per_day,environment)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT(owner,repository_id,environment) DO UPDATE SET installation_id=EXCLUDED.installation_id,
         repository_name=EXCLUDED.repository_name,agent_id=EXCLUDED.agent_id,enabled=EXCLUDED.enabled,
         max_runs_per_day=EXCLUDED.max_runs_per_day,updated_at=now()
       RETURNING id`,
      [
        randomUUID(),
        store.owner,
        data.installationId,
        data.repositoryId,
        repository.full_name,
        data.agentId,
        data.enabled,
        data.maxRunsPerDay,
        data.environment,
      ],
    );
    return { id: saved.rows[0].id };
  });
}

export async function changeDeploymentRule(
  store: PostgresStore,
  ruleId: string,
  enabled: boolean | null,
) {
  const uuid = z.string().uuid().parse(ruleId);
  const allowed = async () => {
    await requireAccountNotDeleted(store);
    const current = await store.query(
      "SELECT agent_id,installation_id,repository_id,repository_name FROM lux_deployment_rules WHERE owner=$1 AND id=$2",
      [store.owner, uuid],
    );
    const rule = current.rows[0];
    ensure(rule, "Deployment rule not found.", 404);
    const agent = await store.get("agent", rule.agent_id);
    requireAutomationAuthority(store, agent.automationId);
    ensure(
      agent.maxCostCents && agent.maxCostCents > 0,
      "Set a cost limit on this agent first.",
      409,
    );
    return rule;
  };
  // GitHub can be slow, so ask before holding the account.
  const checked = enabled ? await allowed() : undefined;
  if (checked) {
    const repository = await github(
      gh.repositoryId,
      `/repos/${checked.repository_name}`,
      await userAccessToken(store, checked.installation_id),
    );
    ensure(
      repository.id === Number(checked.repository_id),
      "GitHub repository access changed.",
      409,
    );
  }
  return store.transaction(async () => {
    await requireAccountNotDeleted(store);
    if (enabled === null) {
      const deleted = await store.query(
        "DELETE FROM lux_deployment_rules WHERE owner=$1 AND id=$2 RETURNING id",
        [store.owner, uuid],
      );
      ensure(deleted.rowCount, "Deployment rule not found.", 404);
    } else {
      if (checked) {
        const rule = await allowed();
        ensure(
          rule.installation_id === checked.installation_id &&
            rule.repository_id === checked.repository_id &&
            rule.repository_name === checked.repository_name,
          "This deployment rule changed. Try again.",
          409,
        );
      }
      const changed = await store.query(
        "UPDATE lux_deployment_rules SET enabled=$3,updated_at=now() WHERE owner=$1 AND id=$2 RETURNING id",
        [store.owner, uuid, enabled],
      );
      ensure(changed.rowCount, "Deployment rule not found.", 404);
    }
    return { saved: true };
  });
}

export async function disconnectInstallation(
  store: PostgresStore,
  installationId: number,
) {
  return store.transaction(async () => {
    await requireAccountNotDeleted(store);
    await loseInstallationAccess(store, {
      installationId,
      owner: store.owner,
    });
    const removed = await store.query(
      "DELETE FROM lux_github_installations WHERE owner=$1 AND installation_id=$2 RETURNING installation_id",
      [store.owner, installationId],
    );
    ensure(removed.rowCount, "GitHub installation not found.", 404);
    return { disconnected: true };
  });
}

export function verifyGithubWebhook(body: Buffer, signature: string | null) {
  const secret = setting("GITHUB_APP_WEBHOOK_SECRET");
  const expected = Buffer.from(
    `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
  );
  const actual = Buffer.from(signature || "");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

const mergedPull = z.object({
  action: z.literal("closed"),
  installation: z.object({ id }),
  repository: z.object({
    id: id.optional(),
    full_name: z.string(),
    default_branch: z.string(),
  }),
  pull_request: z.object({
    id,
    number: id,
    merged: z.literal(true),
    merge_commit_sha: z.string().nullish(),
    merged_at: z.iso.datetime({ offset: true }).nullish(),
    head: z.object({ sha: z.string().regex(/^[a-f0-9]{40}$/) }),
    base: z.object({
      ref: z.string(),
      repo: z.object({ full_name: z.string() }),
    }),
  }),
});

export async function checkMergedPull(
  store: PostgresStore,
  payload: unknown,
  start?: Parameters<typeof verifyMergedPull>[3],
) {
  const parsed = mergedPull.safeParse(payload);
  if (!parsed.success) return;
  const { repository, installation, pull_request: pull } = parsed.data;
  const name = repository.full_name.toLowerCase();
  if (
    pull.base.ref !== repository.default_branch ||
    pull.base.repo.full_name.toLowerCase() !== name
  )
    return;
  const { rows } = await store.query(
    `SELECT p.owner,coalesce(p.current_repository,p.repository) AS publication_repository FROM lux_outcome_pulls p
     JOIN lux_github_installations i ON p.owner=i.owner
     WHERE i.installation_id=$1 AND p.github_id=$2 AND p.number=$3
       AND p.fix='lux' AND (coalesce(p.current_repository,p.repository)=$4 OR EXISTS (
         SELECT 1 FROM lux_deployment_rules r WHERE r.owner=p.owner AND r.installation_id=$1
           AND r.repository_id=$5 AND r.enabled AND r.environment='production'))`,
    [installation.id, pull.id, pull.number, name, repository.id],
  );
  for (const row of rows)
    await verifyMergedPull(
      new PostgresStore(row.owner, store.pool),
      row.publication_repository,
      { ...pull, repositoryId: repository.id },
      start,
    );
}

export async function receiveGithubWebhook(
  store: PostgresStore,
  type: string | null,
  payload: unknown,
) {
  if (type === "pull_request") await checkMergedPull(store, payload);
  if (type === "pull_request" || type === "pull_request_review")
    return notifyPull(store, payload);
  if (type === "github_app_authorization") {
    const event = z
      .object({ action: z.string(), sender: z.object({ id }) })
      .parse(payload);
    if (event.action === "revoked") {
      const revoked = await store.query(
        "DELETE FROM lux_github_installations WHERE github_user_id=$1 RETURNING owner,installation_id",
        [event.sender.id],
      );
      for (const row of revoked.rows)
        await loseInstallationAccess(store, {
          installationId: Number(row.installation_id),
          owner: row.owner,
        });
    }
    return;
  }
  if (type === "installation") {
    const event = z
      .object({ action: z.string(), installation: z.object({ id }) })
      .parse(payload);
    if (event.action === "deleted" || event.action === "suspend") {
      await store.query(
        "DELETE FROM lux_github_installations WHERE installation_id=$1",
        [event.installation.id],
      );
      await loseInstallationAccess(store, {
        installationId: event.installation.id,
      });
    }
    return;
  }
  if (type === "installation_repositories") {
    const event = z
      .object({
        action: z.string(),
        installation: z.object({ id }),
        repositories_removed: z.array(z.object({ id })).optional(),
      })
      .parse(payload);
    if (event.action === "removed" && event.repositories_removed?.length) {
      const repositoryIds = event.repositories_removed.map((item) => item.id);
      await store.query(
        "UPDATE lux_deployment_rules SET enabled=false,last_result='Repository access removed.',updated_at=now() WHERE installation_id=$1 AND repository_id=ANY($2::bigint[])",
        [event.installation.id, repositoryIds],
      );
      await loseInstallationAccess(store, {
        installationId: event.installation.id,
        repositoryIds,
      });
    }
    return;
  }
  if (type !== "deployment_status") return;
  const event = eventInput.parse(payload);
  if (event.deployment_status.state !== "success") return;
  const environment = event.deployment.environment.toLowerCase();
  const rules: { rows: { id: string; owner: string }[] } = await store.query(
    "SELECT id,owner FROM lux_deployment_rules WHERE installation_id=$1 AND repository_id=$2 AND environment=$3 AND enabled ORDER BY id",
    [
      event.installation.id,
      event.repository.id,
      // Vercel names a monorepo's previews "Preview – project".
      environment.startsWith("preview ") ? "preview" : environment,
    ],
  );
  // Each rule waits for GitHub, so one customer doesn't hold up the others.
  await eachOwnerTogether(rules.rows, Infinity, async (rule) => {
    const account = new PostgresStore(rule.owner, store.pool);
    if (environment.startsWith("preview")) {
      await receivePreviewDeployment(account, rule.id, {
        repository: event.repository.full_name,
        deploymentId: event.deployment.id,
        environment,
        sha: event.deployment.sha,
        url:
          event.deployment_status.environment_url ||
          event.deployment_status.target_url,
      });
      return;
    }
    await startProductionDeployment(account, rule.id, event.deployment.id, {
      statusId: event.deployment_status.id,
      succeededAt: event.deployment_status.created_at,
      repositoryId: event.repository.id,
      deployment: event.deployment,
      repository: event.repository.full_name,
      installationId: event.installation.id,
    });
  });
}

// Dispatch retries have the deployment ID but no webhook body. Fetch its
// original creation time and SHA only if a merged fix is actually waiting.
export function productionRevision(
  repository: string,
  token: string,
  id: number,
  observed?: { sha?: string; created_at?: string },
) {
  let revision = observed;
  return {
    repository,
    async includes(commit: string, requestedAt: string) {
      revision ??= await github(
        gh.deploymentRevision,
        `/repos/${repository}/deployments/${id}`,
        token,
      );
      const { sha, created_at } = revision;
      if (
        !sha ||
        !created_at ||
        !(
          Date.parse(created_at) >=
          Math.floor(Date.parse(requestedAt) / 1000) * 1000
        ) ||
        !/^[a-f0-9]{40}$/.test(sha) ||
        !/^[a-f0-9]{40}$/.test(commit)
      )
        return false;
      if (sha === commit) return true;
      const result = await github(
        gh.comparison,
        `/repos/${repository}/compare/${commit}...${sha}?per_page=1`,
        token,
      );
      return result.status === "ahead" || result.status === "identical";
    },
  };
}

// A duplicate webhook never claims a pending event. Only dispatch retries it,
// under the same workspace lock and with the same admission checks.
async function startProductionDeployment(
  account: PostgresStore,
  ruleId: string,
  deploymentId: number,
  delivery?: {
    deployment: z.infer<typeof eventInput>["deployment"];
    statusId: number;
    succeededAt?: string;
    repositoryId: number;
    repository: string;
    installationId: number;
  },
) {
  let deployedProject: string | undefined;
  let revision: Parameters<typeof checkFixesAfterDeploy>[4];
  const readRepository = async (installationId: number, name: string) => {
    const token = await userAccessToken(account, installationId);
    const repository = await github(gh.repositoryId, `/repos/${name}`, token);
    return { repository, token };
  };
  // GitHub can be slow, so ask before holding the account. Skip it for an event
  // that will not start a run.
  const next = (
    await account.query(
      `SELECT r.agent_id,r.installation_id,e.retry_repository FROM lux_deployment_rules r
       LEFT JOIN lux_deployment_events e ON e.rule_id=r.id AND e.deployment_id=$3
       WHERE r.owner=$1 AND r.id=$2 AND r.enabled AND r.environment='production'
         AND CASE WHEN $4::bigint IS NULL
           THEN e.result='pending' AND e.next_attempt_at<=now() AND e.retry_installation_id=r.installation_id
           ELSE e.rule_id IS NULL AND r.installation_id=$4 END
         AND (SELECT count(*) FROM lux_deployment_events d WHERE d.rule_id=r.id AND d.result='queued'
           AND d.created_at>now()-interval '24 hours')<r.max_runs_per_day`,
      [account.owner, ruleId, deploymentId, delivery?.installationId ?? null],
    )
  ).rows[0];
  const asked =
    next &&
    readRepository(
      next.installation_id,
      delivery?.repository ?? next.retry_repository,
    );
  // The failure is saved on the event below.
  await asked?.catch(() => {});
  const admit = async () => {
    const current = (
      await account.query(
        "SELECT agent_id,installation_id,repository_id,repository_name,max_runs_per_day FROM lux_deployment_rules WHERE owner=$1 AND id=$2 AND enabled AND environment='production'",
        [account.owner, ruleId],
      )
    ).rows[0];
    let repositoryName: string;
    let statusId: number;
    let observed: Parameters<typeof productionRevision>[3] =
      delivery?.deployment;
    if (delivery) {
      statusId = delivery.statusId;
      if (
        !current ||
        Number(current.installation_id) !== delivery.installationId ||
        Number(current.repository_id) !== delivery.repositoryId
      )
        return;
      const { sha, created_at } = delivery.deployment;
      const revisionSha = sha && /^[a-f0-9]{40}$/.test(sha) ? sha : null;
      const timestamp = z.iso.datetime({ offset: true });
      const created = timestamp.safeParse(created_at).data;
      const success = timestamp.safeParse(delivery.succeededAt).data;
      const inserted = await account.query(
        `INSERT INTO lux_deployment_events(rule_id,deployment_id,status_id,result,
           production_sha,production_created_at,production_success_at,production_project_id,
           production_repository_id,production_installation_id)
         VALUES($1,$2,$3,'skipped',$4,$5,$6,
           (SELECT (data->>'projectId')::uuid FROM lux_records WHERE owner=$7 AND kind='agent' AND id=$8),$9,$10)
         ON CONFLICT DO NOTHING RETURNING rule_id`,
        [
          ruleId,
          deploymentId,
          delivery.statusId,
          revisionSha,
          created,
          success,
          account.owner,
          current.agent_id,
          delivery.repositoryId,
          delivery.installationId,
        ],
      );
      if (!inserted.rowCount) {
        // A deployment can go live again after a rollback. Advance just the
        // observation, preserving its run, retry state and paid checks.
        // For the same status, fill only the missing clock. A pending
        // deployment still has to recover its own identity and revision.
        await account.query(
          `UPDATE lux_deployment_events SET status_id=$3,production_success_at=$4,
             fix_retry_at=CASE WHEN status_id=$3 THEN fix_retry_at END,
             production_sha=CASE WHEN status_id=$3 THEN production_sha ELSE $5 END,
             production_created_at=CASE WHEN status_id=$3 THEN production_created_at ELSE $6 END
           WHERE rule_id=$1 AND deployment_id=$2 AND (
             (status_id=$3 AND production_success_at IS NULL AND $4::timestamptz IS NOT NULL)
             OR (status_id<>$3 AND EXISTS (
               SELECT 1 FROM lux_deployment_rules r WHERE r.id=$1 AND ${latestStatus}=$3)))`,
          [
            ruleId,
            deploymentId,
            delivery.statusId,
            success,
            revisionSha,
            created,
          ],
        );
        return;
      }
      repositoryName = delivery.repository;
    } else {
      const retry = (
        await account.query(
          `UPDATE lux_deployment_events e SET result='skipped',next_attempt_at=NULL,
             retry_agent_id=NULL,retry_installation_id=NULL,retry_repository=NULL
           FROM lux_deployment_events pending
           WHERE e.rule_id=$1 AND e.deployment_id=$2 AND e.result='pending' AND e.next_attempt_at<=now()
             AND pending.rule_id=e.rule_id AND pending.deployment_id=e.deployment_id
           RETURNING pending.status_id,pending.production_sha,pending.production_created_at,
             pending.production_installation_id,pending.retry_agent_id,pending.retry_installation_id,pending.retry_repository`,
          [ruleId, deploymentId],
        )
      ).rows[0];
      if (
        !retry ||
        !current ||
        current.agent_id !== retry.retry_agent_id ||
        current.installation_id !== retry.retry_installation_id
      )
        return;
      statusId = Number(retry.status_id);
      repositoryName = retry.retry_repository;
      observed = {
        sha: retry.production_sha,
        created_at: retry.production_created_at?.toISOString(),
      };
      // Pre-111 pending rows still identify their original agent and
      // installation. Schedule revision recovery only after matching both.
      if (!retry.production_installation_id) {
        await account.query(
          `UPDATE lux_deployment_events SET production_installation_id=$3,production_repository_id=$4,
             production_project_id=(SELECT (data->>'projectId')::uuid FROM lux_records
               WHERE owner=$5 AND kind='agent' AND id=$6),fix_retry_at=now()
           WHERE rule_id=$1 AND deployment_id=$2`,
          [
            ruleId,
            deploymentId,
            current.installation_id,
            current.repository_id,
            account.owner,
            current.agent_id,
          ],
        );
      }
    }
    const daily = await account.query(
      `SELECT count(*) FILTER (WHERE result='queued' AND created_at>now()-interval '24 hours')::int AS count,
         bool_or(deployment_id>$2) AS newer
       FROM lux_deployment_events WHERE rule_id=$1 AND result IN ('pending','queued')`,
      [ruleId, deploymentId],
    );
    if (daily.rows[0].count >= current.max_runs_per_day) {
      const reason = "Daily deployment run limit reached.";
      await account.query(
        "UPDATE lux_deployment_events SET reason=$3 WHERE rule_id=$1 AND deployment_id=$2",
        [ruleId, deploymentId, reason],
      );
      await account.query(
        "UPDATE lux_deployment_rules SET last_result=$2,updated_at=now() WHERE id=$1",
        [ruleId, reason],
      );
      return;
    }
    const wait = (limit?: number) =>
      account.query(
        `UPDATE lux_deployment_events SET result='pending',next_attempt_at=now()+interval '1 minute',
           retry_agent_id=$3,retry_installation_id=$4,retry_repository=$5
           WHERE rule_id=$1 AND deployment_id=$2
             AND ($6::bigint IS NULL OR now()+interval '1 minute'<created_at+$6*interval '1 millisecond')`,
        [
          ruleId,
          deploymentId,
          current.agent_id,
          current.installation_id,
          repositoryName,
          limit,
        ],
      );
    // Repository investigations read the latest code. Compare deployment IDs
    // under the workspace lock, independent of webhook delivery order.
    let investigationRule = false;
    const replaceOlder = () =>
      account.query(
        `UPDATE lux_deployment_events SET result='skipped',reason='A newer deployment replaced this one.',
           next_attempt_at=NULL,retry_agent_id=NULL,retry_installation_id=NULL,retry_repository=NULL
         WHERE rule_id=$1 AND ((deployment_id<$2 AND result='pending') OR (deployment_id=$2 AND $3))`,
        [ruleId, deploymentId, daily.rows[0].newer],
      );
    await account.query("SAVEPOINT deployment_admission");
    try {
      const { repository, token } = await (asked ??
        readRepository(current.installation_id, repositoryName));
      ensure(
        repository.id === Number(current.repository_id),
        "GitHub repository access changed.",
        409,
      );
      if (current.repository_name !== repositoryName)
        await account.query(
          "UPDATE lux_deployment_rules SET repository_name=$2 WHERE id=$1",
          [ruleId, repositoryName],
        );
      const agent = await account.get("agent", current.agent_id);
      deployedProject = agent.projectId;
      revision = {
        ...productionRevision(repositoryName, token, deploymentId, observed),
        repositoryId: repository.id,
        ruleId,
        mergedOnly: true,
        claim: claimCheck(
          account,
          ruleId,
          deploymentId,
          agent.projectId,
          statusId,
        ),
      };
      ensure(
        agent.maxCostCents && agent.maxCostCents > 0,
        "Set a cost limit on this agent first.",
        409,
      );
      // A busy branch can also occupy the last run slot. Keep the event
      // before attempting a reservation, even in that case.
      const project = await account.get("project", agent.projectId);
      investigationRule =
        !project.privateRepository &&
        !!projectRepository(project) &&
        !agent.nativeRegression &&
        !agent.regression;
      if (investigationRule) {
        const active = await account.active();
        ensure(
          !active.some((run) => run.agentId === agent.id),
          "This agent already has an unfinished run.",
          409,
        );
        await replaceOlder();
        if (daily.rows[0].newer) {
          await account.query("RELEASE SAVEPOINT deployment_admission");
          return;
        }
        const investigation = defaultInvestigation(agent, project);
        const busy = active.find((run) =>
          scopeOverlap({ agent, project, investigation }, runScope(run)),
        );
        if (busy) {
          if ((await wait(MAX_RUN_WAIT_MS)).rowCount) {
            await account.query("RELEASE SAVEPOINT deployment_admission");
            return;
          }
          throw new ScopeConflictError(busy.id, busy.snapshot.agent.name);
        }
      }
      const run = await enqueue(
        account,
        current.agent_id,
        false,
        undefined,
        "deployment",
      );
      await account.update("run", run.id, {
        deployment: {
          repository: repositoryName,
          deploymentId,
          environment: "production",
          url: `https://github.com/${repositoryName}/deployments/${deploymentId}`,
        },
      });
      await account.query(
        "UPDATE lux_deployment_events SET run_id=$3,result='queued',created_at=now() WHERE rule_id=$1 AND deployment_id=$2",
        [ruleId, deploymentId, run.id],
      );
      await account.query(
        "UPDATE lux_deployment_rules SET last_run_id=$2,last_result='Run queued.',updated_at=now() WHERE id=$1",
        [ruleId, run.id],
      );
      await account.query("RELEASE SAVEPOINT deployment_admission");
      revision.mergedOnly = false;
    } catch (error) {
      await account.query("ROLLBACK TO SAVEPOINT deployment_admission");
      logFailure("A deployment could not start its run", error, {
        owner: account.owner,
      });
      if (error instanceof AutomationLookupError) {
        if (investigationRule) await replaceOlder();
        await wait();
        return;
      }
      const reason =
        error instanceof UserError
          ? error.message
          : "Lux could not start this run.";
      await account.query(
        "UPDATE lux_deployment_events SET reason=$3 WHERE rule_id=$1 AND deployment_id=$2",
        [ruleId, deploymentId, reason],
      );
      await account.query(
        "UPDATE lux_deployment_rules SET last_result=$2,updated_at=now() WHERE id=$1",
        [ruleId, reason],
      );
    }
  };
  await admissionTransaction(account, { agentId: next?.agent_id }, admit);
  // Findings someone marked fixed get one check after this deploy. Each
  // check starts in its own transaction, after the deploy run is saved.
  if (deployedProject)
    await checkFixesAfterDeploy(
      account,
      deployedProject,
      String(deploymentId),
      undefined,
      revision,
    );
}

// Use GitHub's order, not delivery order. A newer rollback must supersede
// an older deployment that contained the merge. Never transfer history to a
// different installation or project when a rule is edited.
const currentProduction = `
  FROM lux_deployment_rules r
  JOIN lux_records a ON a.owner=r.owner AND a.kind='agent' AND a.id=r.agent_id
  JOIN lux_deployment_events e ON e.rule_id=r.id AND e.status_id=${latestStatus}
    -- If a replay supplies a previously missing clock, it must also win on time.
    AND (e.production_success_at IS NULL OR e.status_id=r.latest_timed_id)
  WHERE r.enabled AND r.environment='production'
    AND e.production_project_id::text=a.data->>'projectId'
    AND e.production_repository_id=r.repository_id AND e.production_installation_id=r.installation_id
    AND e.fix_checks<${DEPLOY_FIX_CHECK_LIMIT}`;

// Reserve a slot under the same workspace lock as enqueue. Failure rolls
// back both the slot and any partial run or spending reservation.
function claimCheck(
  store: PostgresStore,
  ruleId: string,
  deploymentId: number,
  projectId: string,
  statusId: number,
) {
  return async (merged: boolean) => {
    // A manually marked finding only needs a queued rule run. Older GitHub
    // deliveries have no SHA or timestamp with which to prove a merge.
    const result = await store.query(
      `UPDATE lux_deployment_events d SET fix_checks=fix_checks+1
       WHERE d.rule_id=$1 AND d.deployment_id=$2 AND d.fix_checks<${DEPLOY_FIX_CHECK_LIMIT}
         AND CASE WHEN $5 THEN EXISTS (
           SELECT 1 ${currentProduction}
           AND e.production_sha IS NOT NULL AND e.production_created_at IS NOT NULL
           AND r.owner=$3 AND r.id=$1 AND e.deployment_id=$2 AND e.production_project_id=$4 AND e.status_id=$6)
         ELSE d.result='queued' AND EXISTS (
           SELECT 1 FROM lux_deployment_rules r
           JOIN lux_records a ON a.owner=r.owner AND a.kind='agent' AND a.id=r.agent_id
           WHERE r.owner=$3 AND r.id=$1 AND r.enabled AND r.environment='production'
             AND a.data->>'projectId'=$4::uuid::text) END`,
      [ruleId, deploymentId, store.owner, projectId, merged, statusId],
    );
    return !!result.rowCount;
  };
}

const waitingForProduction = `
  SELECT r.owner,r.id,r.repository_id,r.repository_name,r.installation_id,
    e.deployment_id,e.status_id,e.production_project_id,e.production_sha,e.production_created_at,
    e.fix_attempt_at,e.fix_retry_at,
    (SELECT min(coalesce(t.retry_at,now())) ${deployCandidates(true)}) AS due
  ${currentProduction}`;

export const productionCheckDueSql = `
  SELECT greatest(fix_retry_at,due) FROM (${waitingForProduction}) pending WHERE due IS NOT NULL`;

async function retryProductionChecks(deadline: number) {
  const pool = database();
  const { rows } = await pool.query(
    `SELECT * FROM (${waitingForProduction}) pending
     WHERE due<=now() AND (fix_retry_at IS NULL OR fix_retry_at<=now())
     ORDER BY fix_attempt_at NULLS FIRST,id LIMIT 10`,
  );
  // GitHub can be slow for one customer, so the others don't wait for it.
  await eachOwnerTogether(rows, deadline, async (row) => {
    const store = new PostgresStore(row.owner, pool);
    const deploymentId = Number(row.deployment_id);
    try {
      const key = [row.id, deploymentId, row.status_id];
      const claimed = await store.query(
        `UPDATE lux_deployment_events SET fix_attempt_at=now(),fix_retry_at=now()+interval '1 minute'
         WHERE rule_id=$1 AND deployment_id=$2 AND status_id=$3
           AND (fix_retry_at IS NULL OR fix_retry_at<=now())`,
        key,
      );
      if (!claimed.rowCount) return;
      const token = await userAccessToken(store, Number(row.installation_id));
      const repository = await github(
        gh.repositoryId,
        `/repos/${row.repository_name}`,
        token,
      );
      ensure(
        repository.id === Number(row.repository_id),
        "GitHub repository access changed.",
        409,
      );
      const revision =
        row.production_sha && row.production_created_at
          ? {
              sha: row.production_sha,
              created_at: row.production_created_at.toISOString(),
            }
          : await github(
              gh.deploymentRevision,
              `/repos/${repository.full_name}/deployments/${deploymentId}`,
              token,
            );
      const valid =
        /^[a-f0-9]{40}$/.test(revision.sha) &&
        z.iso.datetime({ offset: true }).safeParse(revision.created_at).success;
      const saved = await store.query(
        `UPDATE lux_deployment_events SET fix_retry_at=NULL,production_sha=$4,production_created_at=$5
         WHERE rule_id=$1 AND deployment_id=$2 AND status_id=$3`,
        [
          ...key,
          valid ? revision.sha : null,
          valid ? revision.created_at : null,
        ],
      );
      if (!saved.rowCount || !valid) return;
      await checkFixesAfterDeploy(
        store,
        row.production_project_id,
        String(deploymentId),
        undefined,
        {
          ...productionRevision(
            repository.full_name,
            token,
            deploymentId,
            revision,
          ),
          repositoryId: repository.id,
          ruleId: row.id,
          mergedOnly: true,
          deadline,
          claim: claimCheck(
            store,
            row.id,
            deploymentId,
            row.production_project_id,
            Number(row.status_id),
          ),
        },
      );
    } catch (error) {
      // Failed provider reads retain the retry time set when claimed.
      logFailure("A fix check after deploy did not start.", error, {
        owner: store.owner,
      });
    }
  });
}

export async function retryDeployments(deadline: number) {
  const pool = database();
  const pending = await pool.query(
    `SELECT r.owner,e.rule_id,e.deployment_id FROM lux_deployment_events e
     JOIN lux_deployment_rules r ON r.id=e.rule_id
     WHERE e.result='pending' AND e.next_attempt_at<=now()
     ORDER BY e.next_attempt_at,e.rule_id,e.deployment_id LIMIT 10`,
  );
  const failures: unknown[] = [];
  // GitHub can be slow for one customer, so the others don't wait for it. One
  // customer's deployments start in order, because they share its run limits.
  await runFollowUpBatch(
    pending.rows.map((row) => ({
      owner: row.owner as string,
      id: row.rule_id as string,
      deployment: Number(row.deployment_id),
    })),
    deadline,
    async ({ owner, id, deployment }) => {
      if (Date.now() >= deadline) return;
      await startProductionDeployment(
        new PostgresStore(owner, pool),
        id,
        deployment,
      ).catch((error) => failures.push(error));
    },
  );
  if (Date.now() < deadline) await retryProductionChecks(deadline);
  if (failures.length) throw failures[0];
}

export function githubReturnDestination(
  agentId: string | undefined,
  returnTo: string | undefined,
  outcome: "connected" | "cancelled" | "failed" | "restart" = "connected",
): URL {
  if (outcome !== "connected") {
    const page = githubReturnDestination(agentId, returnTo);
    page.searchParams.set(
      "github",
      outcome === "restart" && returnTo === "repositories-agents"
        ? "restart-repositories"
        : outcome,
    );
    return page;
  }
  const destination = new URL(appOrigin());
  if (!agentId && returnTo === "create-agent") {
    destination.hash = "agents/create";
    return destination;
  }
  const project = fixSettingsProject(returnTo);
  if (!agentId && project) {
    destination.hash = "workspace/automatic-fixes?detail=" + project;
    return destination;
  }
  if (!agentId && (returnTo === "reviews" || returnTo === "checks")) {
    destination.hash = returnTo;
    return destination;
  }
  if (
    !agentId &&
    (returnTo === "repositories" || returnTo === "repositories-agents")
  ) {
    destination.searchParams.set("github", "repositories");
    destination.hash = returnTo === "repositories" ? "findings" : "agents";
    return destination;
  }
  destination.searchParams.set("github", "connected");
  if (agentId) destination.searchParams.set("agentId", agentId);
  destination.hash = agentId ? `agent/${agentId}` : "agents";
  return destination;
}
