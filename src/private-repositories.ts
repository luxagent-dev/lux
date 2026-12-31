import * as z from "zod";
import { isPersonRemoved, requireAccountNotDeleted } from "./account-status.ts";
import { downloadArchive } from "./code-archive.ts";
import { ensure, UserError } from "./domain.ts";
import type { CodeExcerpt, Finding, Project, Run } from "./domain.ts";
import { evidenceExpired } from "./evidence-retention.ts";
import { newestCommit, repositoryBranches } from "./github-source.ts";
import { PostgresStore } from "./postgres.ts";
import { privateRepositorySchema } from "./private-repository-inputs.ts";
import { projectRepository, repositoryUrl } from "./repository-address.ts";
import { runFinished } from "./run-transitions.ts";
import { seal, unseal } from "./secrets.ts";
import {
  currentWorkspaceRequest,
  requireWorkspaceGrant,
} from "./workspace-request.ts";
import { rolePermissions } from "./workspace-roles.ts";
import type { WorkspaceRole } from "./workspace-roles.ts";

// A private repository is read with a token that GitHub makes for that one
// repository and that can only read files. The token stays on the server: the
// sandbox gets a copy of the code and no credential.

export const privateRepositoriesEnabled = () =>
  process.env.LUX_PRIVATE_REPOSITORIES === "on";

export const ACCESS_LOST = "Lux can no longer read this repository.";

/** GitHub, or this workspace, says that Lux may not read the repository. An
 * outage or an expired connection is a different error. */
export class RepositoryAccessLost extends UserError {
  constructor(message = ACCESS_LOST) {
    super(message, 409);
  }
}

type SavedRepository = {
  project_id: string;
  installation_id: string;
  repository_id: string;
  repository_owner_id: string;
  repository_name: string;
  checked_at: Date;
  lost_at: Date | null;
  lost_reason: string | null;
};

const repositorySchema = z.object({
  id: z.number(),
  full_name: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
  private: z.boolean(),
  owner: z.object({ id: z.number() }),
});
const tokenSchema = z.object({
  token: z.string().min(1),
  permissions: z.record(z.string(), z.string()),
  repositories: z.array(z.object({ id: z.number() })),
});

async function askGithub<T>(
  schema: z.ZodType<T>,
  path: string,
  token: string,
  body?: unknown,
): Promise<T> {
  const response = await fetch(`https://api.github.com${path}`, {
    method: body ? "POST" : "GET",
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      ...(body ? { "content-type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(12000),
  });
  if (response.ok) {
    const parsed = schema.safeParse(await response.json());
    if (parsed.success) return parsed.data;
    throw new Error("GitHub returned an unexpected response.");
  }
  const limited =
    response.status === 429 ||
    response.headers.has("retry-after") ||
    response.headers.get("x-ratelimit-remaining") === "0";
  // GitHub refuses Lux's own key with 401. That is a wrong server setting.
  const refused = body
    ? [403, 404, 422].includes(response.status)
    : [401, 403, 404, 451].includes(response.status);
  if (refused && !limited) throw new RepositoryAccessLost();
  throw new Error(`GitHub answered with HTTP ${response.status}.`);
}

// The person whose GitHub account opens the repository must still be allowed to
// connect GitHub here.
async function requireConnector(store: PostgresStore, actor: string | null) {
  ensure(
    actor,
    "Connect GitHub again before Lux can read private repositories.",
    409,
  );
  const gone = "The person who connected GitHub can no longer do that here.";
  if (await isPersonRemoved(store, actor)) throw new RepositoryAccessLost(gone);
  if (!store.owner.startsWith("workspace:")) {
    if (actor !== store.owner) throw new RepositoryAccessLost(gone);
    return;
  }
  const member = (
    await store.query(
      "SELECT role FROM lux_workspace_members WHERE owner=$1 AND actor=$2 AND revoked_at IS NULL",
      [store.owner, actor],
    )
  ).rows[0];
  if (!member) throw new RepositoryAccessLost(gone);
  const { directoryRole } = await import("./workspace-directory.ts");
  const { workspacePolicy } = await import("./workspace-policy.ts");
  let role: WorkspaceRole;
  try {
    role = await directoryRole(
      store,
      {
        actor,
        owner: store.owner,
        company: true,
        scopes: [],
        delegatedScopes: [],
        method: "GET",
        path: "",
      },
      member.role,
    );
  } catch (error) {
    if (error instanceof UserError && error.status === 403)
      throw new RepositoryAccessLost(gone);
    throw error;
  }
  if (
    !rolePermissions[role].includes("credentials") ||
    !(await workspacePolicy(store)).credentialRoles.includes(role)
  )
    throw new RepositoryAccessLost(gone);
}

/** Checks that the person who connected GitHub may still open repositories here,
 * and returns their token. */
async function connectionToken(store: PostgresStore, installationId: number) {
  ensure(
    privateRepositoriesEnabled(),
    "Private repositories are turned off on this server.",
    409,
  );
  const connection = (
    await store.query(
      "SELECT connected_by FROM lux_github_installations WHERE owner=$1 AND installation_id=$2",
      [store.owner, installationId],
    )
  ).rows[0];
  if (!connection) throw new RepositoryAccessLost();
  await requireConnector(store, connection.connected_by);
  // That module imports this one, so load it when it is needed.
  const { userAccessToken } = await import("./github-deployments.ts");
  return userAccessToken(store, installationId);
}

/** Checks that the person who connected GitHub and the app can both read the
 * repository now, and makes a token that can do nothing else. */
async function repositoryAccess(
  userToken: string,
  installationId: number,
  repositoryId: number,
) {
  const { githubJwt } = await import("./github-deployments.ts");
  // Neither answer needs the other. The person's own access is judged first.
  const [person, app] = await Promise.allSettled([
    askGithub(repositorySchema, `/repositories/${repositoryId}`, userToken),
    askGithub(
      tokenSchema,
      `/app/installations/${installationId}/access_tokens`,
      githubJwt(),
      { repository_ids: [repositoryId], permissions: { contents: "read" } },
    ),
  ]);
  if (person.status === "rejected") throw person.reason;
  if (app.status === "rejected") throw app.reason;
  const repository = person.value;
  const access = app.value;
  if (
    repository.id !== repositoryId ||
    access.repositories.length !== 1 ||
    access.repositories[0]!.id !== repositoryId ||
    access.permissions.contents !== "read"
  )
    throw new Error("GitHub gave a token for something else.");
  return { ...repository, token: access.token };
}

const readAccess = async (
  store: PostgresStore,
  installationId: number,
  repositoryId: number,
) =>
  repositoryAccess(
    await connectionToken(store, installationId),
    installationId,
    repositoryId,
  );

async function savedRepository(store: PostgresStore, projectId: string) {
  return (
    await store.query(
      "SELECT * FROM lux_private_repositories WHERE owner=$1 AND project_id=$2",
      [store.owner, projectId],
    )
  ).rows[0] as SavedRepository | undefined;
}

/** Stops everything that reads the repository, until access returns. */
export async function loseRepositoryAccess(
  store: PostgresStore,
  projects: string | string[],
  reason = ACCESS_LOST,
) {
  const { command } = await import("./hosted-runs.ts");
  await store.transaction(async () => {
    const lost = await store.query(
      `UPDATE lux_private_repositories SET lost_at=now(),lost_reason=$3
       WHERE owner=$1 AND project_id=ANY($2::uuid[]) AND lost_at IS NULL RETURNING project_id`,
      [store.owner, [projects].flat(), reason],
    );
    if (!lost.rowCount) return;
    const ids = lost.rows.map((row) => row.project_id as string);
    for (const id of ids)
      await store.update("project", id, {
        privateRepository: { lost: reason },
      });
    for (const agent of await store.agentsOfProjects(ids))
      if (agent.intervalMinutes || agent.cronExpression || agent.queuedStart)
        await store.update("agent", agent.id, {
          intervalMinutes: 0,
          cronExpression: undefined,
          nextRunAt: undefined,
          scheduleWaitingSince: undefined,
          queuedStart: undefined,
          scheduleDisabledReason: ACCESS_LOST,
        });
    for (const run of await store.active())
      if (
        ids.includes(run.snapshot.project.id) &&
        !runFinished(run) &&
        !["stopping", "cleaning"].includes(run.state)
      )
        await command(store, run.id, "stop", undefined, ACCESS_LOST);
  });
}

async function followRepository(
  store: PostgresStore,
  projectId: string,
  repository: string,
) {
  await store.transaction(async () => {
    const project = await store.get("project", projectId);
    const before = projectRepository(project);
    if (!before || before === repository) return;
    await store.query(
      "UPDATE lux_private_repositories SET repository_name=$3 WHERE owner=$1 AND project_id=$2",
      [store.owner, projectId, repository],
    );
    await store.update("project", projectId, {
      origin: repositoryUrl(repository),
      ...(project.name === before ? { name: repository } : {}),
    });
  });
}

/** Opens a project's private repository after checking access with GitHub.
 * Returns nothing for a project that reads a public one. */
export async function openPrivateRepository(
  store: PostgresStore,
  projectId: string,
) {
  const saved = await savedRepository(store, projectId);
  if (!saved) return undefined;
  if (saved.lost_at) throw new RepositoryAccessLost(saved.lost_reason!);
  try {
    const found = await readAccess(
      store,
      Number(saved.installation_id),
      Number(saved.repository_id),
    );
    // A new owner decides anew who may read the code.
    if (found.owner.id !== Number(saved.repository_owner_id))
      throw new RepositoryAccessLost(
        "This repository has a new owner on GitHub. Add it again to keep reading it.",
      );
    if (found.full_name !== saved.repository_name)
      await followRepository(store, projectId, found.full_name);
    // The removal may have arrived while GitHub answered.
    const current = await store.query(
      "UPDATE lux_private_repositories SET checked_at=now() WHERE owner=$1 AND project_id=$2 AND lost_at IS NULL RETURNING project_id",
      [store.owner, projectId],
    );
    if (!current.rowCount) throw new RepositoryAccessLost();
    return { repository: found.full_name, token: found.token };
  } catch (error) {
    if (error instanceof RepositoryAccessLost)
      await loseRepositoryAccess(store, projectId, error.message);
    throw error;
  }
}

const RECHECK_MS = 5 * 60000;
/** For a run in progress. GitHub sends no message for every way to lose access. */
export async function recheckPrivateRepository(
  store: PostgresStore,
  projectId: string,
) {
  const saved = await savedRepository(store, projectId);
  if (!saved || saved.lost_at) throw new RepositoryAccessLost();
  if (Date.now() - saved.checked_at.getTime() >= RECHECK_MS)
    await openPrivateRepository(store, projectId);
}

/** The commit that a run would read. */
export async function projectCommit(
  store: PostgresStore,
  project: Pick<Project, "origin"> & { id: string },
  branch?: string | null,
) {
  const access = await openPrivateRepository(store, project.id);
  const repository = access?.repository ?? projectRepository(project)!;
  return {
    repository,
    ...(await newestCommit(repository, branch, access?.token)),
    ...(access ? { private: true as const } : {}),
  };
}

export async function openRunArchive(store: PostgresStore, run: Run) {
  const access = await openPrivateRepository(store, run.snapshot.project.id);
  if (!access) throw new RepositoryAccessLost();
  return downloadArchive(
    access.repository,
    run.investigation!.commit,
    access.token,
  );
}

// Adding a private repository shows its code to everyone in the workspace, so
// it takes the same permission as connecting GitHub.
async function requireAdder(store: PostgresStore) {
  await requireWorkspaceGrant(store);
  const context = currentWorkspaceRequest();
  const refusal =
    "Only someone who can connect GitHub in this workspace can add a private repository.";
  ensure(context, refusal, 403);
  ensure(context.scopes.includes("credentials"), refusal, 403);
  const { requireWorkspacePolicy } = await import("./workspace-policy.ts");
  await requireWorkspacePolicy(store, context, "credentialRoles");
  return context.actor;
}

/** The branches of a private repository that is not in the workspace yet. */
export async function privateBranches(store: PostgresStore, input: unknown) {
  const { installationId, repositoryId } = privateRepositorySchema.parse(input);
  await requireAdder(store);
  const found = await readAccess(store, installationId, repositoryId);
  return repositoryBranches(found.full_name, undefined, found.token);
}

/** The branches of a repository, with the access its project already has. */
export async function workspaceBranches(
  store: PostgresStore,
  repository: string,
  link?: string,
) {
  const project = (await store.list("project")).find(
    (item) =>
      item.privateRepository &&
      projectRepository(item)?.toLowerCase() === repository.toLowerCase(),
  );
  const access = project && (await openPrivateRepository(store, project.id));
  return repositoryBranches(
    access?.repository ?? repository,
    link,
    access?.token,
  );
}

/** Adds a private repository, or gives one that lost access back to Lux. */
export async function addPrivateRepository(
  store: PostgresStore,
  input: unknown,
  createProject: (
    input: { origin: string },
    existing: Project[],
  ) => Promise<Project>,
) {
  const { installationId, repositoryId } = privateRepositorySchema.parse(input);
  await requireAdder(store);
  const found = await readAccess(store, installationId, repositoryId);
  ensure(
    found.private,
    "This repository is public. Choose it by its address.",
    409,
  );
  return store.transaction(async () => {
    await requireAccountNotDeleted(store);
    const actor = await requireAdder(store);
    const projects = await store.list("project");
    const saved = (
      await store.query(
        "SELECT project_id FROM lux_private_repositories WHERE owner=$1 AND repository_id=$2",
        [store.owner, repositoryId],
      )
    ).rows[0];
    const origin = repositoryUrl(found.full_name);
    const known = projects.find((item) =>
      saved
        ? item.id === saved.project_id
        : item.origin.toLowerCase() === origin.toLowerCase(),
    );
    const project = known ?? (await createProject({ origin }, projects));
    await store.query(
      `INSERT INTO lux_private_repositories(owner,project_id,installation_id,repository_id,repository_owner_id,repository_name,added_by)
       VALUES($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT(owner,project_id) DO UPDATE SET installation_id=EXCLUDED.installation_id,
         repository_id=EXCLUDED.repository_id,repository_owner_id=EXCLUDED.repository_owner_id,
         repository_name=EXCLUDED.repository_name,added_by=EXCLUDED.added_by,added_at=now(),checked_at=now(),
         lost_at=NULL,lost_reason=NULL`,
      [
        store.owner,
        project.id,
        installationId,
        repositoryId,
        found.owner.id,
        found.full_name,
        actor,
      ],
    );
    await followRepository(store, project.id, found.full_name);
    return store.update("project", project.id, { privateRepository: {} });
  });
}

/** After GitHub is connected again, gives back what this connection can read. */
export async function restoreRepositoryAccess(
  store: PostgresStore,
  installationId: number,
) {
  if (!privateRepositoriesEnabled()) return;
  const { rows } = await store.query(
    "SELECT * FROM lux_private_repositories WHERE owner=$1 AND lost_at IS NOT NULL LIMIT 50",
    [store.owner],
  );
  if (!rows.length) return;
  const userToken = await connectionToken(store, installationId).catch(
    () => undefined,
  );
  if (!userToken) return;
  const repositories = [];
  // Each asks GitHub two questions together, so four keep eight open at most.
  for (let offset = 0; offset < rows.length; offset += 4)
    repositories.push(
      ...(await Promise.all(
        (rows.slice(offset, offset + 4) as SavedRepository[]).map(
          async (saved) => ({
            saved,
            // Without access, it belongs to another connection or is still not
            // readable.
            found: await repositoryAccess(
              userToken,
              installationId,
              Number(saved.repository_id),
            ).catch(() => undefined),
          }),
        ),
      )),
    );
  for (const { saved, found } of repositories) {
    if (found?.owner.id !== Number(saved.repository_owner_id)) continue;
    await store.transaction(async () => {
      await store.query(
        "UPDATE lux_private_repositories SET installation_id=$3,lost_at=NULL,lost_reason=NULL,checked_at=now() WHERE owner=$1 AND project_id=$2",
        [store.owner, saved.project_id, installationId],
      );
      await store.update("project", saved.project_id, {
        privateRepository: {},
      });
    });
    await followRepository(store, saved.project_id, found.full_name);
  }
}

const LOST_AT_ONCE = 50;

/** GitHub said that these repositories, or a whole connection, are gone. */
export async function loseInstallationAccess(
  store: PostgresStore,
  where: { installationId: number; repositoryIds?: number[]; owner?: string },
) {
  const { rows } = await store.query(
    `SELECT owner,project_id FROM lux_private_repositories
     WHERE installation_id=$1 AND ($2::bigint[] IS NULL OR repository_id=ANY($2::bigint[]))
       AND ($3::text IS NULL OR owner=$3) AND lost_at IS NULL`,
    [where.installationId, where.repositoryIds ?? null, where.owner ?? null],
  );
  for (const owner of new Set(rows.map((row) => row.owner as string))) {
    const account =
      owner === store.owner ? store : new PostgresStore(owner, store.pool);
    const ids = rows
      .filter((row) => row.owner === owner)
      .map((row) => row.project_id as string);
    // Groups keep each hold on the account short.
    for (let at = 0; at < ids.length; at += LOST_AT_ONCE)
      await loseRepositoryAccess(account, ids.slice(at, at + LOST_AT_ONCE));
  }
}

const codeContext = (owner: string, findingId: string) =>
  `${owner}:${findingId}:private-code`;

/** Saves quoted lines apart from their finding. Call it in the transaction that
 * saves the finding, and save the finding without the lines. */
export async function savePrivateCode(
  store: PostgresStore,
  finding: Pick<Finding, "id" | "runId" | "projectId">,
  excerpts: CodeExcerpt[],
) {
  const saved = await store.query(
    `INSERT INTO lux_private_code(owner,finding_id,run_id,project_id,value)
     SELECT $1,$2,$3,$4,$5 FROM lux_private_repositories
     WHERE owner=$1 AND project_id=$4 AND lost_at IS NULL`,
    [
      store.owner,
      finding.id,
      finding.runId,
      finding.projectId,
      seal(
        JSON.stringify(excerpts.map(({ url, text }) => ({ url, text }))),
        codeContext(store.owner, finding.id),
      ),
    ],
  );
  // Access was lost while the report was checked, so nothing is saved.
  if (!saved.rowCount) throw new RepositoryAccessLost();
}

/** The quoted lines of a finding, or why they can't be shown. */
export async function readPrivateCode(store: PostgresStore, findingId: string) {
  const finding = await store.get("finding", findingId);
  const none = (unavailable: string) => ({ excerpts: [], unavailable });
  const saved = await savedRepository(store, finding.projectId);
  if (!saved || saved.lost_at || !privateRepositoriesEnabled())
    return none(ACCESS_LOST);
  const row = (
    await store.query(
      "SELECT value FROM lux_private_code WHERE owner=$1 AND finding_id=$2",
      [store.owner, findingId],
    )
  ).rows[0];
  if (!row || (await evidenceExpired(store, finding.runId)))
    return none("The quoted code was deleted with the run's evidence.");
  return {
    excerpts: z
      .array(z.object({ url: z.string(), text: z.string() }))
      .parse(
        JSON.parse(unseal(row.value, codeContext(store.owner, findingId))),
      ),
  };
}
