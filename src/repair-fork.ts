import * as z from "zod";
import { ensure, UserError, type Run, type Project } from "./domain.ts";
import { gh, github, type GithubRequest } from "./github-deployments.ts";
import { HOSTED_SERVER } from "./hosted-service.ts";
import { githubRepositoryPattern } from "./github-issue-draft.ts";
import { identityDirectory, identityKind, personId } from "./identity.ts";
import { sharedPublishingReleased } from "./publisher-environment.ts";
import { projectRepository } from "./repository-address.ts";
import { currentWorkspaceRequest } from "./workspace-request.ts";
import { requireWorkspacePolicy, workspacePolicy } from "./workspace-policy.ts";
import type { PostgresStore } from "./postgres.ts";
import { repairBody, repairTitle } from "./repair-description.ts";
import {
  checkedRepair,
  commitCredit,
  createRepairCommit,
} from "./repair-github.ts";

const publisher = "lux-qa";
const id = z.number().int().positive();
const account = z.object({
  id,
  login: z.literal(publisher),
  type: z.literal("User"),
});
const unavailable = "This fix cannot be published from this account.";
const changed = "The repository or branch changed. Review the fix again.";

// These are the two hosted sign-in subjects, never an email, workspace
// owner, delegated identity, GitHub handle or project setting.
function configuration() {
  // A standalone server, preview or worker must never become a publisher
  // just because a developer supplied the same settings.
  if (
    !sharedPublishingReleased ||
    process.env.VERCEL !== "1" ||
    process.env.VERCEL_ENV !== "production" ||
    (process.env.VERCEL_TARGET_ENV !== undefined &&
      process.env.VERCEL_TARGET_ENV !== "production") ||
    process.env.APP_ORIGIN !== HOSTED_SERVER ||
    (process.env.LUX_RUNTIME ?? "hosted") !== "hosted" ||
    process.env.LUX_RUN_ID ||
    process.env.LUX_QA_PUBLISHING !== "1" ||
    identityKind() !== "clerk"
  )
    return;
  const ids = process.env.LUX_QA_APPROVERS?.split(",") ?? [];
  const raw = process.env.LUX_QA_GITHUB_ID;
  const token = process.env.LUX_QA_GITHUB_TOKEN;
  if (
    ids.length !== 2 ||
    ids[0] === ids[1] ||
    !ids.every((owner) => personId(owner)) ||
    !raw ||
    !/^[1-9]\d*$/.test(raw) ||
    !Number.isSafeInteger(Number(raw)) ||
    !token?.trim()
  )
    return;
  return { ids, publisherId: Number(raw), token };
}
function permitted(owner: string) {
  const context = currentWorkspaceRequest();
  const config = configuration();
  if (
    !config ||
    !context?.sessionId ||
    context.owner !== owner ||
    !config.ids.includes(context.actor) ||
    context.accessId ||
    context.accessKind ||
    context.chatConnectionId ||
    context.serviceAccountId ||
    !context.scopes.includes("run")
  )
    return;
  return { context, config };
}
export async function forkOption(store: PostgresStore, project: Project) {
  const access = permitted(store.owner);
  if (!access || project.privateRepository || !projectRepository(project))
    return;
  const { role, company } = access.context;
  if (company) {
    const policy = await workspacePolicy(store);
    if (
      !role ||
      !policy.exportRoles.includes(role) ||
      !policy.spendingRoles.includes(role)
    )
      return;
  }
  return projectRepository(project);
}
export async function forkApprover(store: PostgresStore) {
  const access = permitted(store.owner);
  ensure(access, unavailable, 403);
  const { context, config } = access;
  await requireWorkspacePolicy(store, context, "exportRoles");
  await (
    await identityDirectory()
  ).requireActiveSession(context.actor, context.sessionId!);
  return { actor: context.actor, publisherId: config.publisherId };
}

const repository = z.object({
  id,
  full_name: z.string(),
  private: z.literal(false),
});
const upstream = repository.extend({
  visibility: z.literal("public"),
  default_branch: z.string().min(1),
  archived: z.literal(false),
  disabled: z.literal(false),
});
export function forkSource(project: Project, source: Run) {
  ensure(sharedPublishingReleased, unavailable, 403);
  const name = projectRepository(project);
  ensure(
    name &&
      githubRepositoryPattern.test(name) &&
      !name.split("/").some((value) => /^\.+$/.test(value)) &&
      name.split("/")[0]!.toLowerCase() !== publisher &&
      !project.privateRepository &&
      source.snapshot.project.id === project.id &&
      !source.snapshot.project.privateRepository &&
      projectRepository(source.snapshot.project) === name &&
      !source.pullRequest &&
      !source.fixCheck &&
      !source.nativeCheck &&
      !source.repair &&
      source.investigation &&
      !source.investigation.private &&
      source.investigation.repository.toLowerCase() === name.toLowerCase(),
    changed,
    409,
  );
  return name;
}
const readPublic: GithubRequest = (path) =>
  github(z.unknown(), path, undefined, {
    redirect: "error",
    cache: "no-store",
  });
export async function publicDestination(name: string) {
  const repo = upstream.parse(await readPublic("/repos/" + name));
  ensure(repo.full_name.toLowerCase() === name.toLowerCase(), changed, 409);
  return { repo, api: readPublic };
}

const forkSchema = repository.extend({
  owner: account,
  fork: z.literal(true),
  parent: repository,
  permissions: z.object({ push: z.literal(true) }),
});
const pull = z.object({
  id,
  number: id,
  html_url: z.string(),
  user: account,
  body: z.string(),
  title: z.string(),
  draft: z.boolean(),
  head: z.object({
    ref: z.string(),
    sha: z.string(),
    repo: repository.extend({ owner: account }),
  }),
  base: z.object({ ref: z.string(), sha: z.string(), repo: repository }),
});
export type ForkPatch = ReturnType<typeof checkedRepair> & {
  credit: Awaited<ReturnType<typeof commitCredit>>;
};
export async function forkCredit(run: Run) {
  return commitCredit(
    run,
    readPublic,
    "/repos/" + run.repair!.repository,
    run.repair!.baseBranch!,
  );
}

// The token never leaves this transport. Redirects, error bodies and headers
// from GitHub are not forwarded to the dashboard, the sandbox or diagnostics.
async function publisherClient(
  expected: number,
  signal: AbortSignal,
  writeUntil: number,
) {
  const config = configuration();
  ensure(config?.publisherId === expected, unavailable, 403);
  const api: GithubRequest = async (path, method = "GET", body) => {
    ensure(method === "GET" || Date.now() < writeUntil, changed, 409);
    const response = await fetch("https://api.github.com" + path, {
      method,
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]),
      headers: {
        Authorization: "Bearer " + config.token,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "Content-Type": "application/json",
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }).catch(() => undefined);
    if (
      response?.status === 404 &&
      method === "GET" &&
      /^\/repos\/lux-qa\/[^/]+$/.test(path)
    )
      return null;
    ensure(
      response?.ok,
      "GitHub could not confirm publication. Retry this fix.",
      502,
    );
    if (path === "/user")
      ensure(
        response.headers.get("x-oauth-scopes")?.trim() === "public_repo",
        unavailable,
        403,
      );
    return response.json().catch(() => undefined);
  };
  const user = account.safeParse(await api("/user"));
  ensure(user.success && user.data.id === expected, unavailable, 403);
  return api;
}

// Only invalidate a candidate that has never reached the branch write.
// Once a commit is reserved, the recovery path must check GitHub first.
export class StaleForkCandidate extends UserError {}

export async function publishFork(
  run: Run,
  patch: ForkPatch,
  publisherId: number,
  saveCommit: (sha: string) => Promise<void>,
  signal: AbortSignal,
  writeUntil: number,
) {
  const { plan, payload, credit, baseBranch } = patch;
  const root = "/repos/" + plan.repository;
  const name = publisher + "/" + plan.repository.split("/")[1];
  const prefix = "/repos/" + name;
  const api = await publisherClient(publisherId, signal, writeUntil);
  let sha = run.repairCommit;
  const verifyBase = async () => {
    const { repo } = await publicDestination(plan.repository);
    ensure(repo.id === plan.fork!.repositoryId, changed, 409);
    if (repo.default_branch === baseBranch) {
      const ref = gh.ref.parse(
        await api(root + "/git/ref/heads/" + encodeURIComponent(baseBranch)),
      );
      if (ref.object.sha === plan.baseSha) return;
    }
    if (!sha) throw new StaleForkCandidate(changed, 409);
    throw new UserError(changed, 409);
  };
  // Check for a previous submission before creating anything. A response
  // can be lost after GitHub has accepted the PR and before we save its ID.
  const head = publisher + ":" + plan.branch;
  const prior = z
    .array(z.unknown())
    .max(1)
    .parse(
      await api(
        root + "/pulls?state=all&per_page=100&head=" + encodeURIComponent(head),
      ),
    );
  // An absent PR is actionable only after a successful all-states lookup.
  // Recovery stops here, before any path that could write to GitHub.
  if (!writeUntil && !prior.length) {
    const { repo } = await publicDestination(plan.repository);
    ensure(repo.id === plan.fork!.repositoryId, changed, 409);
    return;
  }
  ensure(!prior.length || run.repairCommit, changed, 409);
  if (!prior.length) await verifyBase();
  let remote = await api(prefix);
  if (!prior.length && remote === null) {
    await api(root + "/forks", "POST", { default_branch_only: true });
    remote = await api(prefix);
  }
  const fork = forkSchema.safeParse(remote);
  ensure(
    fork.success &&
      fork.data.full_name.toLowerCase() === name.toLowerCase() &&
      fork.data.owner.id === publisherId &&
      fork.data.parent.id === plan.fork!.repositoryId &&
      fork.data.parent.full_name.toLowerCase() ===
        plan.repository.toLowerCase(),
    "GitHub hasn't confirmed the fork. Retry this fix.",
    409,
  );
  if (!prior.length) {
    const refs = gh.matchingRefs.parse(
      await api(prefix + "/git/matching-refs/heads/" + plan.branch),
    );
    const existing = refs.find(
      (item) => item.ref === "refs/heads/" + plan.branch,
    );
    ensure(!existing || existing.object.sha === sha, changed, 409);
    if (!sha) {
      const parent = gh.commit.parse(
        await api(root + "/git/commits/" + plan.startSha),
      );
      const { commit } = await createRepairCommit(
        api,
        prefix,
        plan,
        payload,
        parent.tree.sha,
        credit,
      );
      await saveCommit(commit.sha);
      sha = commit.sha;
    }
    if (!existing)
      await api(prefix + "/git/refs", "POST", {
        ref: "refs/heads/" + plan.branch,
        sha,
      });
    await verifyBase();
    const ref = gh.ref.parse(
      await api(prefix + "/git/ref/heads/" + plan.branch),
    );
    ensure(ref.object.sha === sha, changed, 409);
  }
  ensure(sha, changed, 409);
  const title = repairTitle(payload.summary, plan.title);
  const body = repairBody(plan, payload, sha, run.execution);
  const result = pull.safeParse(
    prior.length
      ? prior[0]
      : await api(root + "/pulls", "POST", {
          title,
          body,
          head,
          base: baseBranch,
          draft: true,
          maintainer_can_modify: false,
        }),
  );
  ensure(result.success, "GitHub could not confirm the pull request.", 409);
  const pr = result.data;
  ensure(
    (prior.length || pr.draft) &&
      pr.user.id === publisherId &&
      pr.head.repo.id === fork.data.id &&
      pr.head.repo.owner.id === publisherId &&
      pr.head.repo.full_name.toLowerCase() === name.toLowerCase() &&
      pr.head.ref === plan.branch &&
      pr.head.sha === sha &&
      pr.base.repo.id === plan.fork!.repositoryId &&
      pr.base.repo.full_name.toLowerCase() === plan.repository.toLowerCase() &&
      pr.base.ref === baseBranch &&
      // GitHub reports the current tip of the target branch on later reads.
      // The immutable head commit already pins the approved parent.
      (prior.length || pr.base.sha === plan.baseSha) &&
      pr.title === title &&
      pr.body.replaceAll("\r\n", "\n").trimEnd() === body.trimEnd() &&
      pr.html_url.toLowerCase() ===
        (
          "https://github.com/" +
          plan.repository +
          "/pull/" +
          pr.number
        ).toLowerCase(),
    "The pull request does not match the approved fix.",
    409,
  );
  return pr;
}
