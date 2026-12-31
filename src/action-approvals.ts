import { prepareIssueApproval } from "./issue-access.ts";
import { memberId, personOwner } from "./identity.ts";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { PROVIDERS } from "./models.ts";
import { moneyText } from "./pricing.ts";
import * as z from "zod";
import {
  allowanceChangeSchema,
  costReconciliationSchema,
} from "./account-allowances.ts";
import {
  approvalActions,
  approvalDurations,
  approvalState,
  durationLabels,
  durationMilliseconds,
  grantSummary,
  isApprovalAction,
  type ApprovalAction,
  type ApprovalFact,
} from "./action-approval-policy.ts";
import {
  requestedAllowance,
  reviewApproval,
  type ReviewedAccount,
} from "./approval-review.ts";
import { requireOperator } from "./operator-access.ts";
import { readNamedAccount } from "./operator-accounts.ts";
import { operatorChangeFacts } from "./operator-admins.ts";
import { platformLimitFacts } from "./operator-limits.ts";
import {
  billingBindingInput,
  workspaceAllowanceInput,
} from "./workspace-billing-inputs.ts";
import { ssoBindingInput, ssoRecoveryInput } from "./workspace-sso-inputs.ts";
import { alertRecipientSchema, recipientProjects } from "./alert-recipients.ts";
import { appOrigin } from "./agent-oauth.ts";
import type { CustomerAccess } from "./customer-access.ts";
import { requiredScope, tokenSchema } from "./customer-access.ts";
import { permissionLabels } from "./customer-permissions.ts";
import { ensure } from "./domain.ts";
import { FINDING_INVITER_ACTIVE } from "./invitation-access.ts";
import {
  findingTeamInviteAcceptSchema,
  findingTeamInviteSchema,
} from "./finding-team-inputs.ts";
import { supportAccessSchema } from "./support-access-inputs.ts";
import { deploymentRuleSchema } from "./deployment-inputs.ts";
import type { DeploymentEnvironment } from "./deployment-inputs.ts";
import { log } from "./operational-logs.ts";
import type { PostgresStore } from "./postgres.ts";
import { digest } from "./secrets.ts";
import {
  normalizeApiPath,
  workspacePermission,
} from "./workspace-permissions.ts";
import { currentWorkspaceRequest } from "./workspace-request.ts";

// Agents ask for sensitive actions here. A route listed below runs for an
// agent only after the account owner approves that exact request in the
// browser, or a standing approval with the same scope covers it.

const runsAfter = (environment: DeploymentEnvironment) =>
  environment === "preview"
    ? "Each pull request preview. Lux comments on the pull request."
    : "Each production deployment";
// The facts are for the owner and the agent. The scope is what a standing
// approval must match, and what the approval page needs to look up itself.
type Prepared = { facts: ApprovalFact[]; scope: Record<string, string> };
type Request = {
  store: PostgresStore;
  access: CustomerAccess;
  match: RegExpMatchArray;
  body: unknown;
  query: URLSearchParams;
};
type Route = {
  method: string;
  pattern: RegExp;
  action: ApprovalAction;
  applies?: (body: unknown) => boolean;
  prepare: (request: Request) => Promise<Prepared>;
};

const kindLabels: Record<string, string> = {
  automation: "Automation webhook",
  github: "GitHub",
  slack: "Slack",
  discord: "Discord",
  email: "Email",
};

const allowanceFacts = (
  input: z.infer<typeof allowanceChangeSchema>,
): ApprovalFact[] => [
  { label: "Runs at once", value: String(input.concurrentRuns) },
  { label: "Spending each month", value: moneyText(input.monthlyCents) },
  {
    label: "Customer's own limits",
    value: input.applyToUserLimits ? "Set to the same" : "Not raised",
  },
  { label: "Reason", value: input.reason },
];
async function companyFact(
  store: PostgresStore,
  workspace: string,
): Promise<ApprovalFact> {
  const { rows } = await store.query(
    "SELECT name FROM lux_workspaces WHERE owner=$1 AND deleted_at IS NULL",
    [workspace],
  );
  ensure(rows[0], "Workspace not found.", 404);
  return { label: "Company", value: rows[0].name };
}

const routes: Route[] = [
  {
    method: "POST",
    pattern: /^\/projects\/([a-f0-9-]{36})\/issue$/,
    action: "issue.write",
    prepare: ({ store, match, access, body }) =>
      prepareIssueApproval(store, match[1]!, access, body),
  },
  {
    method: "POST",
    pattern: /^\/findings\/team\/invites$/,
    action: "team.invite",
    async prepare({ access, body, query }) {
      const input = findingTeamInviteSchema.parse(body);
      const email = input.email.toLowerCase();
      const workspace = query.get("workspaceOwner") || access.owner;
      return {
        facts: [
          { label: "Email", value: email },
          { label: "Role", value: input.role === "admin" ? "Admin" : "Member" },
          {
            label: "Queue",
            value:
              workspace === access.owner
                ? "Your queue"
                : `Shared queue of ${memberId(workspace)}`,
          },
        ],
        scope: { workspace, domain: email.split("@")[1]!, role: input.role },
      };
    },
  },
  {
    method: "POST",
    pattern: /^\/findings\/team\/invites\/accept$/,
    action: "team.accept",
    async prepare({ store, body }) {
      const { token } = findingTeamInviteAcceptSchema.parse(body);
      const invite = (
        await store.query(
          `SELECT i.email,i.role FROM lux_finding_team_invites i WHERE i.token_hash=$1
           AND i.cancelled_at IS NULL AND i.accepted_at IS NULL AND i.expires_at>now() AND ${FINDING_INVITER_ACTIVE}`,
          [digest(token)],
        )
      ).rows[0];
      ensure(invite, "This invitation expired or was already used.", 404);
      return {
        facts: [
          { label: "Invited email", value: invite.email },
          {
            label: "Role",
            value: invite.role === "admin" ? "Admin" : "Member",
          },
        ],
        scope: { email: invite.email },
      };
    },
  },
  {
    method: "POST",
    pattern: /^\/tokens$/,
    action: "token.create",
    async prepare({ access, body }) {
      const input = tokenSchema.parse(body);
      ensure(
        input.scopes.every((scope) => access.scopes.includes(scope)),
        "An agent can create a token only with permissions it already has.",
        403,
      );
      return {
        facts: [
          { label: "Name", value: input.name },
          {
            label: "Permissions",
            value: input.scopes
              .map((scope) => permissionLabels[scope])
              .join(", "),
          },
          {
            label: "Expires",
            value: `In ${input.expiresInDays} ${input.expiresInDays === 1 ? "day" : "days"}`,
          },
        ],
        scope: {},
      };
    },
  },
  {
    method: "DELETE",
    pattern: /^\/tokens\/([a-f0-9-]{36})$/,
    action: "token.revoke",
    async prepare({ store, access, match }) {
      const token = (
        await store.query(
          "SELECT name FROM lux_customer_tokens WHERE owner=$1 AND id=$2 AND revoked_at IS NULL",
          [access.owner, z.string().uuid().parse(match[1])],
        )
      ).rows[0];
      ensure(token, "API token not found.", 404);
      return { facts: [{ label: "Token", value: token.name }], scope: {} };
    },
  },
  {
    method: "DELETE",
    pattern: /^\/connections\/([a-f0-9-]{36})$/,
    action: "connection.revoke",
    async prepare({ store, access, match }) {
      const connection = (
        await store.query(
          "SELECT name,redirect_uri FROM lux_agent_connections WHERE owner=$1 AND id=$2 AND revoked_at IS NULL",
          [access.owner, z.string().uuid().parse(match[1])],
        )
      ).rows[0];
      ensure(connection, "Connection not found.", 404);
      return {
        facts: [
          { label: "Application", value: connection.name },
          {
            label: "Returns to",
            value: new URL(connection.redirect_uri).origin,
          },
        ],
        scope: {},
      };
    },
  },
  {
    method: "POST",
    pattern: /^\/account\/webhook\/test$/,
    action: "webhook.test",
    async prepare({ query }) {
      const kind = query.get("kind") || "";
      ensure(!kind || kind in kindLabels, "Choose a notification destination.");
      return {
        facts: kind ? [{ label: "Destination", value: kindLabels[kind]! }] : [],
        scope: { kind },
      };
    },
  },
  {
    method: "POST",
    pattern: /^\/account\/webhook\/recipients$/,
    action: "alert.recipient",
    async prepare({ store, body }) {
      const { email, projectIds } = alertRecipientSchema.parse(body);
      return {
        facts: [
          { label: "Email", value: email },
          {
            label: "Projects",
            value: projectIds
              ? (await recipientProjects(store, projectIds)).join(", ")
              : "All projects",
          },
        ],
        scope: {},
      };
    },
  },
  {
    method: "POST",
    pattern: /^\/deployments\/github\/rules$/,
    action: "deployment.rule",
    async prepare({ store, body }) {
      const input = deploymentRuleSchema.parse(body);
      const agent = await store.get("agent", input.agentId);
      return {
        facts: [
          { label: "Repository", value: input.repositoryName },
          { label: "Runs after", value: runsAfter(input.environment) },
          { label: "Agent", value: agent.name },
          { label: "Runs per day", value: String(input.maxRunsPerDay) },
        ],
        scope: {},
      };
    },
  },
  {
    method: "PUT",
    pattern: /^\/deployments\/github\/rules\/([a-f0-9-]{36})$/,
    action: "deployment.rule",
    // Pausing only lowers spend, so it needs no approval.
    applies: (body) =>
      (body as { enabled?: unknown } | undefined)?.enabled === true,
    async prepare({ store, access, match }) {
      const rule = (
        await store.query(
          "SELECT repository_name,environment,agent_id,max_runs_per_day FROM lux_deployment_rules WHERE owner=$1 AND id=$2",
          [access.owner, match[1]],
        )
      ).rows[0];
      ensure(rule, "Deployment rule not found.", 404);
      const agent = await store.get("agent", rule.agent_id);
      return {
        facts: [
          { label: "Repository", value: rule.repository_name },
          { label: "Runs after", value: runsAfter(rule.environment) },
          { label: "Agent", value: agent.name },
          { label: "Runs per day", value: String(rule.max_runs_per_day) },
        ],
        scope: {},
      };
    },
  },
  {
    method: "POST",
    pattern: /^\/runs\/([a-f0-9-]{36})\/support-access$/,
    action: "support.access",
    async prepare({ store, match, body }) {
      const { hours } = supportAccessSchema.parse(body);
      const run = await store.get("run", match[1]!);
      return {
        facts: [
          { label: "App", value: run.snapshot.project.origin },
          { label: "Agent", value: run.snapshot.agent.name },
          { label: "Started", value: run.createdAt },
          {
            label: "Support can read",
            value: "This run's tasks, activity, evidence, and findings",
          },
          { label: "For", value: hours === 1 ? "1 hour" : `${hours} hours` },
        ],
        scope: {},
      };
    },
  },
  {
    method: "DELETE",
    pattern: /^\/deployments\/github\/installations\/(\d+)$/,
    action: "github.disconnect",
    async prepare({ store, access, match }) {
      const installationId = Number(match[1]);
      ensure(
        Number.isSafeInteger(installationId) && installationId > 0,
        "GitHub installation not found.",
        404,
      );
      const installation = (
        await store.query(
          "SELECT account_login FROM lux_github_installations WHERE owner=$1 AND installation_id=$2",
          [access.owner, installationId],
        )
      ).rows[0];
      ensure(installation, "GitHub installation not found.", 404);
      return {
        facts: [{ label: "GitHub account", value: installation.account_login }],
        scope: {},
      };
    },
  },
  {
    method: "DELETE",
    pattern: /^\/integrations\/linear$/,
    action: "linear.disconnect",
    async prepare() {
      return { facts: [], scope: {} };
    },
  },
  {
    method: "PUT",
    pattern: /^\/operator\/accounts\/(user_[A-Za-z0-9_-]+)\/allowance$/,
    action: "operator.allowance",
    async prepare({ store, match, body }) {
      await requireOperator(store, "edit");
      const input = allowanceChangeSchema.parse(body);
      return {
        facts: [
          { label: "Account", value: match[1]! },
          ...allowanceFacts(input),
        ],
        scope: {
          account: personOwner(match[1]!, "clerk"),
          ...requestedAllowance.save(input),
        },
      };
    },
  },
  {
    method: "PUT",
    pattern: /^\/operator\/limits$/,
    action: "operator.limits",
    async prepare({ store, body }) {
      return { facts: await platformLimitFacts(store, body), scope: {} };
    },
  },
  {
    method: "PUT",
    pattern: /^\/operator\/workspace-allowance$/,
    action: "operator.workspace_allowance",
    async prepare({ store, body }) {
      await requireOperator(store, "edit");
      const input = workspaceAllowanceInput.parse(body);
      return {
        facts: [
          await companyFact(store, input.workspace),
          ...allowanceFacts(input),
        ],
        scope: { account: input.workspace, ...requestedAllowance.save(input) },
      };
    },
  },
  {
    method: "PUT",
    pattern: /^\/operator\/workspace-sso$/,
    action: "operator.workspace_sso",
    async prepare({ store, body }) {
      await requireOperator(store, "edit");
      const input = ssoBindingInput.parse(body);
      return {
        facts: [
          await companyFact(store, input.workspace),
          { label: "Clerk organization", value: input.organizationId },
          { label: "Clerk connection", value: input.connectionId },
          { label: "Reason", value: input.reason },
        ],
        scope: {},
      };
    },
  },
  {
    method: "POST",
    pattern: /^\/operator\/workspace-sso\/recover$/,
    action: "operator.workspace_sso_recover",
    async prepare({ store, body }) {
      await requireOperator(store, "edit");
      const input = ssoRecoveryInput.parse(body);
      return {
        facts: [
          await companyFact(store, input.workspace),
          { label: "Reason", value: input.reason },
        ],
        scope: {},
      };
    },
  },
  {
    method: "PUT",
    pattern: /^\/operator\/workspace-billing$/,
    action: "operator.workspace_billing",
    async prepare({ store, body }) {
      await requireOperator(store, "edit");
      const input = billingBindingInput.parse(body);
      return {
        facts: [
          await companyFact(store, input.workspace),
          { label: "Stripe customer", value: input.customerId || "None" },
          { label: "Reason", value: input.reason },
        ],
        scope: {},
      };
    },
  },
  {
    method: "PUT",
    pattern:
      /^\/operator\/accounts\/(user_[A-Za-z0-9_-]+)\/cost-reconciliation$/,
    action: "operator.cost",
    async prepare({ store, match, body }) {
      await requireOperator(store, "edit");
      const input = costReconciliationSchema.parse(body);
      return {
        facts: [
          { label: "Account", value: match[1]! },
          {
            label: "Provider",
            value:
              input.provider === "fly" ? "Fly.io" : PROVIDERS[input.provider],
          },
          {
            label: "Period",
            value: `${input.periodStart} to ${input.periodEnd}`,
          },
          {
            label: "Amount",
            value: `$${(input.actualUsdMicros / 1e6).toFixed(2)}`,
          },
          { label: "Source", value: input.source },
        ],
        scope: { account: personOwner(match[1]!, "clerk") },
      };
    },
  },
  {
    method: "PUT",
    pattern: /^\/operator\/admins\/(user_[A-Za-z0-9_-]+)$/,
    action: "operator.role",
    async prepare({ store, match, body }) {
      return {
        facts: await operatorChangeFacts(store, match[1]!, body, false),
        scope: {},
      };
    },
  },
  {
    method: "DELETE",
    pattern: /^\/operator\/admins\/(user_[A-Za-z0-9_-]+)$/,
    action: "operator.remove",
    async prepare({ store, match, body }) {
      return {
        facts: await operatorChangeFacts(store, match[1]!, body, true),
        scope: {},
      };
    },
  },
];

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, stable((value as Record<string, unknown>)[key])]),
    );
  return value;
}

async function accessName(store: PostgresStore, access: CustomerAccess) {
  if (access.id.startsWith("chat:slack:")) return "Slack";
  if (access.id.startsWith("chat:discord:")) return "Discord";
  const row = (
    await store.query(
      `SELECT name FROM lux_agent_connections WHERE owner=$1 AND id::text=$2
       UNION ALL
       SELECT name FROM lux_customer_tokens WHERE owner=$1 AND id::text=$2
       LIMIT 1`,
      [
        access.serviceAccountId ? access.owner : (access.actor ?? access.owner),
        access.id,
      ],
    )
  ).rows[0];
  return row?.name || "An agent";
}

export function approvalUrl(id: string) {
  return `${appOrigin()}/approve/${id}`;
}

function approvalRequired(row: {
  id: string;
  action: ApprovalAction;
  expires_at: Date;
}) {
  const url = approvalUrl(row.id);
  const wait = `/approvals/requests/${row.id}/wait`;
  // Most agents in a company workspace can't read the approval, so they can't
  // wait for it either.
  const context = currentWorkspaceRequest();
  const canWait =
    !context?.company ||
    context.scopes.includes(workspacePermission("GET", wait, context.role));
  return Response.json(
    {
      error: canWait
        ? `Ask the account owner to approve this at ${url}. Then call GET ${wait} until waiting is false. If it was approved, repeat the same request.`
        : `Ask a workspace administrator to approve this at ${url}. Then repeat the same request.`,
      approval: {
        id: row.id,
        action: row.action,
        title: approvalActions[row.action].title,
        url,
        expiresAt: new Date(row.expires_at).toISOString(),
      },
    },
    { status: 403, headers: { "Cache-Control": "no-store" } },
  );
}

const pendingMinutes = 15;
const approvedMinutes = 60;
const pendingLimit = 20;

export type AgentActionGate =
  | { kind: "open" }
  | { kind: "approval"; response: Response }
  | {
      kind: "approved";
      issueGrant?: string;
      approverEmail?: string;
      // Gives the approval back when the action fails, so a retry can use it.
      release: () => Promise<void>;
    };

// Decides whether an agent may take the action in this request now.
export async function gateAgentAction(
  store: PostgresStore,
  access: CustomerAccess,
  request: globalThis.Request,
): Promise<AgentActionGate> {
  const url = new URL(request.url);
  const path = normalizeApiPath(url.pathname).replace(
    /^\/api(?:\/v1)?(?=\/|$)/,
    "",
  );
  const method = request.method;
  const candidates = routes.filter(
    (route) => route.method === method && route.pattern.test(path),
  );
  if (!candidates.length) return { kind: "open" };
  ensure(
    access.scopes.includes(requiredScope(method, path)),
    "API token does not permit this operation.",
    403,
  );
  let body: unknown;
  if (method !== "GET") {
    const text = await request.clone().text();
    ensure(text.length <= 65536, "Request body is too large.", 413);
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch {
      ensure(false, "Send a JSON body.");
    }
  }
  const route = candidates.find(
    (candidate) => !candidate.applies || candidate.applies(body),
  );
  if (!route) return { kind: "open" };
  const match = path.match(route.pattern)!;
  const prepared = await route.prepare({
    store,
    access,
    match,
    body,
    query: url.searchParams,
  });
  const query = [...url.searchParams].sort(([a], [b]) => a.localeCompare(b));
  const requestHash = digest(
    JSON.stringify(
      stable([
        route.action,
        method,
        path,
        query,
        body ?? null,
        ...(route.action === "issue.write" ? [prepared.scope.grant] : []),
      ]),
    ),
  );
  const policy = approvalActions[route.action];
  const name = await accessName(store, access);
  return store.transaction(async () => {
    await store.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
      `approval:${access.owner}:${access.id}:${requestHash}`,
    ]);
    if ("perHour" in policy) {
      const recent = await store.query(
        "SELECT count(*)::int AS n FROM lux_action_uses WHERE owner=$1 AND action=$2 AND used_at>now()-interval '1 hour'",
        [access.owner, route.action],
      );
      ensure(
        recent.rows[0].n < policy.perHour,
        `An agent can do this ${policy.perHour} times an hour. Try again later.`,
        429,
      );
    }
    const useId = randomUUID();
    const recordUse = () =>
      store.query(
        "INSERT INTO lux_action_uses(id,owner,action) VALUES($1,$2,$3)",
        [useId, access.owner, route.action],
      );
    const removeUse = () =>
      store.query("DELETE FROM lux_action_uses WHERE id=$1", [useId]);
    const grant = (
      await store.query(
        `UPDATE lux_action_grants SET last_used_at=now() WHERE id=(
           SELECT id FROM lux_action_grants WHERE owner=$1 AND access_id=$2
           AND action=$3 AND scope=$4::jsonb AND revoked_at IS NULL
           AND (expires_at IS NULL OR expires_at>now())
           ORDER BY created_at LIMIT 1 FOR UPDATE)
         RETURNING id`,
        [access.owner, access.id, route.action, JSON.stringify(prepared.scope)],
      )
    ).rows[0];
    if (grant) {
      await recordUse();
      return {
        kind: "approved" as const,
        release: async () => {
          await removeUse();
        },
      };
    }
    // A standing decision authorizes execution only through its grant.
    const approved = (
      await store.query(
        `UPDATE lux_action_approvals SET used_at=now() WHERE id=(
           SELECT id FROM lux_action_approvals WHERE owner=$1 AND access_id=$2
           AND request_hash=$3 AND decision='approved' AND used_at IS NULL
           AND grant_id IS NULL
           AND expires_at>now() ORDER BY created_at DESC LIMIT 1 FOR UPDATE)
         RETURNING id,approver_email`,
        [access.owner, access.id, requestHash],
      )
    ).rows[0];
    if (approved) {
      await recordUse();
      return {
        kind: "approved" as const,
        issueGrant:
          route.action === "issue.write" ? prepared.scope.grant : undefined,
        approverEmail:
          route.action === "issue.write"
            ? undefined
            : approved.approver_email || undefined,
        release: async () => {
          await store.query(
            "UPDATE lux_action_approvals SET used_at=NULL WHERE id=$1",
            [approved.id],
          );
          await removeUse();
        },
      };
    }
    const pending = (
      await store.query(
        `SELECT id,action,expires_at FROM lux_action_approvals WHERE owner=$1
         AND access_id=$2 AND request_hash=$3 AND decision IS NULL
         AND expires_at>now() ORDER BY created_at DESC LIMIT 1`,
        [access.owner, access.id, requestHash],
      )
    ).rows[0];
    if (pending)
      return { kind: "approval" as const, response: approvalRequired(pending) };
    const waiting = await store.query(
      "SELECT count(*)::int AS n FROM lux_action_approvals WHERE owner=$1 AND decision IS NULL AND expires_at>now()",
      [access.owner],
    );
    ensure(
      waiting.rows[0].n < pendingLimit,
      "Too many approval requests are waiting. Approve or deny them in Lux first.",
      429,
    );
    const created = (
      await store.query(
        `INSERT INTO lux_action_approvals
         (id,owner,access_id,access_name,action,request_hash,facts,scope,expires_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,now()+make_interval(mins => $9))
         RETURNING id,action,expires_at`,
        [
          randomUUID(),
          access.owner,
          access.id,
          name,
          route.action,
          requestHash,
          JSON.stringify(prepared.facts),
          JSON.stringify(prepared.scope),
          pendingMinutes,
        ],
      )
    ).rows[0];
    return { kind: "approval" as const, response: approvalRequired(created) };
  });
}

type ApprovalRow = {
  id: string;
  action: string;
  access_name: string;
  facts: ApprovalFact[];
  scope: Record<string, string>;
  created_at: Date;
  expires_at: Date;
  decision: "approved" | "denied" | null;
  used_at: Date | null;
  grant_id: string | null;
};

function presentApproval(row: ApprovalRow) {
  const action = isApprovalAction(row.action) ? row.action : undefined;
  ensure(action, "Approval request not found.", 404);
  return {
    id: row.id,
    action,
    title: approvalActions[action].title,
    accessName: row.access_name,
    facts: row.facts,
    state: approvalState(row),
    standing: !!row.grant_id,
    // What a longer approval would cover, shown before the owner chooses.
    covers:
      approvalActions[action].durations.length > 1
        ? grantSummary(action, row.scope)
        : null,
    durations: approvalActions[action].durations.map((value) => ({
      value,
      label: durationLabels[value],
    })),
    createdAt: new Date(row.created_at).toISOString(),
    expiresAt: new Date(row.expires_at).toISOString(),
  };
}
export type ActionApprovalView = ReturnType<typeof presentApproval>;

async function approvalRow(store: PostgresStore, id: string) {
  const row = (
    await store.query(
      "SELECT * FROM lux_action_approvals WHERE owner=$1 AND id=$2",
      [store.owner, z.string().uuid().parse(id)],
    )
  ).rows[0] as ApprovalRow | undefined;
  ensure(row, "Approval request not found.", 404);
  return row;
}

export async function readActionApproval(store: PostgresStore, id: string) {
  return presentApproval(await approvalRow(store, id));
}

// What the owner reads before deciding. It can name another account's person
// and show their spending, which agents don't get, so it is only for the
// approval page and not part of the API.
export async function readApprovalPage(store: PostgresStore, id: string) {
  const row = await approvalRow(store, id);
  const approval = presentApproval(row);
  let account: ReviewedAccount | undefined;
  if (row.scope.account)
    try {
      account = await readNamedAccount(store, row.scope.account);
    } catch (error) {
      // The saved facts are enough to decide.
      log.error("The account of an approval could not be read", error);
    }
  const grant = row.grant_id
    ? (
        await store.query(
          `SELECT expires_at,revoked_at IS NULL AND (expires_at IS NULL OR expires_at>now()) AS live
           FROM lux_action_grants WHERE owner=$1 AND id=$2`,
          [store.owner, row.grant_id],
        )
      ).rows[0]
    : undefined;
  return {
    ...approval,
    review: reviewApproval(approval, row.scope, account),
    // How long the agent can repeat this, when the owner chose more than once.
    grant: approval.standing
      ? {
          live: !!grant?.live,
          expiresAt: grant?.expires_at
            ? new Date(grant.expires_at).toISOString()
            : null,
        }
      : null,
  };
}
export type ApprovalPageView = Awaited<ReturnType<typeof readApprovalPage>>;

export const approvalDecisionSchema = z
  .object({
    decision: z.enum(["approve", "deny"]),
    duration: z.enum(approvalDurations).default("once"),
  })
  .strict();

// The owner's browser decision. approverEmail is the verified sign-in email.
export async function decideActionApproval(
  store: PostgresStore,
  id: string,
  raw: unknown,
  approverEmail: string | undefined,
) {
  const input = approvalDecisionSchema.parse(raw);
  const uuid = z.string().uuid().parse(id);
  return store.transaction(async () => {
    const row = (
      await store.query(
        "SELECT * FROM lux_action_approvals WHERE owner=$1 AND id=$2 FOR UPDATE",
        [store.owner, uuid],
      )
    ).rows[0] as (ApprovalRow & { access_id: string }) | undefined;
    ensure(row, "Approval request not found.", 404);
    const state = approvalState(row);
    ensure(
      state !== "expired",
      "This request expired. Ask the agent to try again.",
      409,
    );
    ensure(state === "pending", "This request was already decided.", 409);
    ensure(isApprovalAction(row.action), "Approval request not found.", 404);
    if (input.decision === "deny") {
      await store.query(
        "UPDATE lux_action_approvals SET decision='denied',decided_at=now() WHERE id=$1",
        [uuid],
      );
      return readActionApproval(store, uuid);
    }
    const durations: readonly string[] = approvalActions[row.action].durations;
    ensure(
      durations.includes(input.duration),
      "Choose how long this approval lasts.",
    );
    if (row.action === "team.accept")
      ensure(
        approverEmail?.toLowerCase() === row.scope.email,
        `Sign in with ${row.scope.email} to accept this invitation.`,
        403,
      );
    let grantId: string | null = null;
    if (input.duration !== "once") {
      grantId = randomUUID();
      const milliseconds = durationMilliseconds[input.duration];
      await store.query(
        `INSERT INTO lux_action_grants(id,owner,access_id,access_name,action,scope,expires_at)
         VALUES($1,$2,$3,$4,$5,$6,$7)`,
        [
          grantId,
          store.owner,
          row.access_id,
          row.access_name,
          row.action,
          JSON.stringify(row.scope),
          milliseconds === null ? null : new Date(Date.now() + milliseconds),
        ],
      );
    }
    await store.query(
      `UPDATE lux_action_approvals SET decision='approved',decided_at=now(),
       approver_email=$2,grant_id=$3,
       expires_at=now()+make_interval(mins => $4) WHERE id=$1`,
      [uuid, approverEmail?.toLowerCase() || null, grantId, approvedMinutes],
    );
    return readActionApproval(store, uuid);
  });
}

export async function listActionApprovals(store: PostgresStore) {
  const [grants, requests] = await Promise.all([
    store.query(
      // A disconnected agent can no longer use its approvals, so hide them.
      `SELECT g.id,g.action,g.access_name,g.scope,g.created_at,g.expires_at,
       g.last_used_at FROM lux_action_grants g WHERE g.owner=$1
       AND g.revoked_at IS NULL AND (g.expires_at IS NULL OR g.expires_at>now())
       AND (g.access_id LIKE 'chat:%'
         OR EXISTS (SELECT 1 FROM lux_agent_connections c WHERE c.owner=g.owner
           AND c.id::text=g.access_id AND c.revoked_at IS NULL AND c.expires_at>now())
         OR EXISTS (SELECT 1 FROM lux_customer_tokens t WHERE t.owner=g.owner
           AND t.id::text=g.access_id AND t.revoked_at IS NULL AND t.expires_at>now()))
       ORDER BY g.created_at DESC`,
      [store.owner],
    ),
    store.query(
      `SELECT * FROM lux_action_approvals WHERE owner=$1 AND decision IS NULL
       AND expires_at>now() ORDER BY created_at DESC LIMIT 50`,
      [store.owner],
    ),
  ]);
  return {
    grants: grants.rows
      .filter((row) => isApprovalAction(row.action))
      .map((row) => ({
        id: row.id,
        action: row.action as ApprovalAction,
        summary: grantSummary(row.action, row.scope),
        accessName: row.access_name,
        createdAt: new Date(row.created_at).toISOString(),
        expiresAt: row.expires_at
          ? new Date(row.expires_at).toISOString()
          : null,
        lastUsedAt: row.last_used_at
          ? new Date(row.last_used_at).toISOString()
          : null,
      })),
    requests: (requests.rows as ApprovalRow[])
      .filter((row) => isApprovalAction(row.action))
      .map((row) => ({ ...presentApproval(row), url: approvalUrl(row.id) })),
  };
}

export async function endActionGrant(store: PostgresStore, id: string) {
  const result = await store.query(
    "UPDATE lux_action_grants SET revoked_at=COALESCE(revoked_at,now()) WHERE owner=$1 AND id=$2 RETURNING id",
    [store.owner, z.string().uuid().parse(id)],
  );
  ensure(result.rowCount, "Approval not found.", 404);
  return { ended: true };
}

// Old requests, ended approvals and hourly counts are only history.
export async function removeOldActionApprovals(pool: Pool, limit = 500) {
  await pool.query(
    `DELETE FROM lux_action_approvals WHERE id = ANY(ARRAY(
       SELECT id FROM lux_action_approvals
       WHERE expires_at < now() - interval '30 days' LIMIT $1))`,
    [limit],
  );
  await pool.query(
    `DELETE FROM lux_action_grants WHERE id = ANY(ARRAY(
       SELECT id FROM lux_action_grants
       WHERE revoked_at < now() - interval '30 days'
          OR expires_at < now() - interval '30 days' LIMIT $1))`,
    [limit],
  );
  await pool.query(
    `DELETE FROM lux_action_uses WHERE id = ANY(ARRAY(
       SELECT id FROM lux_action_uses
       WHERE used_at < now() - interval '1 day' LIMIT $1))`,
    [limit],
  );
}
