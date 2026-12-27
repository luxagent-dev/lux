import { messageLink } from "./message-links.ts";
import { isAccountDeleted, withCustomerOperation } from "./account-status.ts";
import { requiredScope } from "./customer-access.ts";
import type { CustomerAccess } from "./customer-access.ts";
import { digest } from "./secrets.ts";
import { workspacePermission } from "./workspace-permissions.ts";
import { withWorkspaceRequest } from "./workspace-request.ts";
import { workspaceAutomationAccess } from "./service-accounts.ts";
import { chatAgentOption, chatAgentRevision } from "./chat-agent.ts";
import { createHash } from "node:crypto";
import * as z from "zod";
import { appOrigin } from "./agent-oauth.ts";
import { requireActiveAccount } from "./customer-account.ts";
import { customerRequest } from "./customer-requests.ts";
import { ensure, UserError } from "./domain.ts";
import { hostedAPI } from "./hosted-api.ts";
import { personId } from "./identity.ts";
import { database, PostgresStore } from "./postgres.ts";

const uuid = z.uuid();
const queuedResponse = z.object({
  queued: z.literal(true),
  agentId: uuid,
  message: z.string(),
});
export type ChatRunInput = {
  kind: "slack" | "discord";
  userId: string;
  workspaceId: string;
  channelId: string;
  messageId: string;
  text?: string;
};

export type ChatAgent = {
  id: string;
  name: string;
  target: string;
  task: string;
  maxMinutes: number;
  maxCostCents: number;
  revision: string;
  model?: string;
  execution?: "openai_hosted" | "local_worker";
};

export { chatAgentOption, chatAgentRevision } from "./chat-agent.ts";

export function requestedAgent(text: string) {
  const value = text
    .trim()
    .replace(/[.!?]+$/, "")
    .trim();
  if (/^(agents|run)$/i.test(value)) return { all: true };
  const explicit = /^start\s+([a-f\d-]{36})$/i.exec(value);
  if (explicit) return { id: uuid.parse(explicit[1]) };
  const natural =
    /^(?:find\s+(?:a\s+)?bugs?|test|check)(?:\s+in|\s+on)?\s+(.+)$/i.exec(
      value,
    );
  ensure(
    natural,
    "Ask Lux to find a bug in a saved app, or use start <agent ID>.",
  );
  return { name: natural[1]!.trim() };
}

type ChatConnection = {
  id: string;
  owner: string;
  connected_actor: string | null;
};

function matchingConnections(
  store: Pick<PostgresStore, "query">,
  input: ChatRunInput,
  webhookId?: string,
) {
  return store.query(
    `SELECT id,owner,connected_actor FROM lux_webhooks WHERE kind=$1 AND oauth_managed=true
       AND (CASE WHEN $5::uuid IS NOT NULL THEN id=$5
                 ELSE kind<>'slack' OR slack_mentions_enabled=true END)
       AND connected_user_id=$2 AND
       (CASE WHEN kind='slack' THEN slack_team_id ELSE discord_guild_id END)=$3 AND
       (CASE WHEN kind='slack' THEN slack_channel_id ELSE discord_channel_id END)=$4`,
    [
      input.kind,
      input.userId,
      input.workspaceId,
      input.channelId,
      webhookId ?? null,
    ],
  );
}

export async function withChatRequest<T>(
  input: ChatRunInput,
  request: Request,
  work: (
    store: PostgresStore,
    access: CustomerAccess,
    connectionId: string,
  ) => Promise<T>,
  options: {
    discordTokenOwner?: string;
    expectedConnectionId?: string;
    webhookId?: string;
  } = {},
) {
  const { discordTokenOwner, expectedConnectionId, webhookId } = options;
  const { rows } = await matchingConnections(database(), input, webhookId);
  const connection = rows[0] as ChatConnection | undefined;
  ensure(
    rows.length <= 1,
    "This channel has more than one Lux connection.",
    409,
  );
  // The separate trusted Discord fallback only represents a personal account.
  const fallback =
    input.kind === "discord" &&
    discordTokenOwner &&
    !discordTokenOwner.startsWith("workspace:")
      ? discordTokenOwner
      : undefined;
  const owner = connection?.owner || fallback;
  const connectionId = connection?.id || "bot";
  ensure(
    owner,
    webhookId
      ? "Only the person who connected this channel can start a fix check."
      : "Connect this channel to your Lux account first.",
    403,
  );
  ensure(
    !discordTokenOwner || owner === discordTokenOwner,
    "Discord is connected to a different Lux account.",
    403,
  );
  // Only the owner of a personal account can connect a channel to it.
  const actor = owner.startsWith("workspace:")
    ? connection?.connected_actor
    : owner;
  ensure(
    actor && !actor.startsWith("workspace:"),
    "Reconnect this channel to Lux to use chat commands.",
    403,
  );
  // A connection can outlive its account, such as one left by an older version.
  if (personId(actor, "local")) await requireActiveAccount(actor);
  const store = new PostgresStore(owner);
  const access: CustomerAccess = {
    id: `chat:${input.kind}:${connectionId}`,
    owner,
    actor,
    scopes: ["read", "write", "run", "cleanup"],
  };
  return withWorkspaceRequest(request, actor, access, (context) => {
    ensure(
      context.owner === owner && context.actor === actor,
      "This request does not match the connected workspace.",
      403,
    );
    // The customer transaction rechecks the human grant under the workspace lock.
    return withCustomerOperation(() =>
      store.transaction(async () => {
        const current = await matchingConnections(store, input, webhookId);
        const linked = current.rows[0] as ChatConnection | undefined;
        ensure(
          current.rows.length <= 1 &&
            linked?.id === connection?.id &&
            linked?.owner === connection?.owner &&
            linked?.connected_actor === connection?.connected_actor &&
            (!expectedConnectionId || connectionId === expectedConnectionId),
          "This channel is no longer connected to Lux.",
          403,
        );
        if (actor !== owner)
          ensure(
            !(await isAccountDeleted(store, actor)),
            "Account is deleted.",
            403,
          );
        const automation = await workspaceAutomationAccess(store);
        if (automation) {
          context.delegatedScopes = context.delegatedScopes.filter((scope) =>
            automation.scopes.includes(scope),
          );
          context.scopes = context.scopes.filter((scope) =>
            context.delegatedScopes.includes(scope),
          );
        }
        // Company roles do not apply in someone's own account.
        const { pathname } = new URL(request.url);
        ensure(
          context.scopes.includes(
            context.company
              ? workspacePermission(request.method, pathname, context.role)
              : requiredScope(request.method, pathname),
          ),
          "API token does not permit this operation.",
          403,
        );
        return work(
          store,
          { ...access, scopes: [...context.scopes], role: context.role },
          connectionId,
        );
      }),
    );
  });
}

export async function prepareChatRun(
  input: ChatRunInput,
  discordTokenOwner?: string,
  agentId?: string,
) {
  ensure(
    agentId || (input.text && input.text.length <= 4000),
    "Request is too long.",
  );
  return withChatRequest(
    input,
    new Request(`${appOrigin()}/api/v1/agents`),
    async (store) => {
      const agents = await store.list("agent");
      const choice = agentId
        ? { id: uuid.parse(agentId) }
        : requestedAgent(input.text!);
      const matches = agents.filter((agent) =>
        "id" in choice
          ? agent.id === choice.id
          : "all" in choice
            ? true
            : /^(my app|the app|my site|the site)$/i.test(choice.name)
              ? true
              : agent.name.toLowerCase() === choice.name.toLowerCase(),
      );
      ensure(
        matches.length,
        agents.length
          ? `Choose a saved agent: ${agents
              .slice(0, 5)
              .map((agent) => agent.name)
              .join(", ")}.`
          : "Create an agent in Lux first.",
        409,
      );
      const selected = matches.slice(0, 25);
      const projects = await Promise.all(
        [...new Set(selected.map((agent) => agent.projectId))].map((id) =>
          store.get("project", id),
        ),
      );
      const byProject = new Map(
        projects.map((project) => [project.id, project]),
      );
      const options = selected.map((agent) =>
        chatAgentOption(agent, byProject.get(agent.projectId)!),
      );
      return options.length === 1
        ? { kind: "preview" as const, agent: options[0]! }
        : {
            kind: "choices" as const,
            agents: options,
            more: matches.length > 25,
          };
    },
    { discordTokenOwner },
  );
}

export async function startChatRun(
  input: ChatRunInput,
  discordTokenOwner?: string,
  agentId?: string,
  revision?: string,
) {
  ensure(agentId, "Select an agent before starting.");
  uuid.parse(agentId);
  ensure(
    revision && /^[a-f0-9]{12}$/.test(revision),
    "This preview is invalid. Ask Lux again.",
    409,
  );
  const sentAt =
    input.kind === "slack"
      ? Number(input.messageId) * 1000
      : Number((BigInt(input.messageId) >> 22n) + 1420070400000n);
  ensure(
    Number.isFinite(sentAt) &&
      Date.now() - sentAt <= 15 * 60_000 &&
      sentAt <= Date.now() + 60_000,
    "This preview expired. Ask Lux again.",
    409,
  );
  const request = new Request(`${appOrigin()}/api/v1/agents/${agentId}/runs`, {
    method: "POST",
  });
  return withChatRequest(
    input,
    request,
    async (store, access, connectionId) => {
      const owner = store.owner;
      const connected = connectionId !== "bot";
      const key = `chat_${createHash("sha256")
        .update(JSON.stringify([input.kind, connectionId, input.messageId]))
        .digest("hex")}`;
      const receiptKey =
        access.actor !== owner ? `${digest(access.actor!)}:${key}` : key;
      const prior = await store.query(
        "SELECT response FROM lux_customer_requests WHERE owner=$1 AND request_key=$2",
        [owner, receiptKey],
      );
      if (prior.rowCount) {
        const waiting = queuedResponse.safeParse(prior.rows[0]!.response);
        if (waiting.success) {
          ensure(
            waiting.data.agentId === agentId,
            "This request already started another agent. Ask Lux again.",
            409,
          );
          return {
            waiting: waiting.data.message,
            link: await messageLink(
              input.kind,
              store,
              appOrigin(),
              "agent",
              agentId,
            ),
            replayed: true,
            connected,
          };
        }
        const run = z.object({ id: uuid }).parse(prior.rows[0]!.response);
        const existing = await store.get("run", run.id);
        ensure(
          existing.agentId === agentId,
          "This request already started another agent. Ask Lux again.",
          409,
        );
        return {
          runId: run.id,
          link: await messageLink(
            input.kind,
            store,
            appOrigin(),
            "run",
            run.id,
          ),
          replayed: true,
          connected,
        };
      }
      const agent = await store.get("agent", agentId);
      const project = await store.get("project", agent.projectId);
      ensure(
        chatAgentRevision(agent, project) === revision,
        "This agent changed. Ask Lux for a new preview.",
        409,
      );
      const check = await hostedAPI(
        new Request(`${appOrigin()}/api/v1/agents/${agent.id}/preflight`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        }),
        owner,
        access,
        store,
      );
      ensure(check.ok, "Lux could not check this agent.", check.status);
      const preflight = z
        .object({
          ready: z.boolean(),
          checks: z.array(z.object({ status: z.string(), detail: z.string() })),
        })
        .parse(await check.json());
      if (!preflight.ready)
        throw new UserError(
          preflight.checks.find((item) => item.status === "fail")?.detail ||
            "This agent is not ready.",
          409,
        );
      const request = new Request(
        `${appOrigin()}/api/v1/agents/${agent.id}/runs`,
        {
          method: "POST",
          headers: { "idempotency-key": key },
        },
      );
      const response = await customerRequest(
        request,
        access,
        (value, shared) => hostedAPI(value, owner, access, shared),
        store,
      );
      ensure(response.ok, "Lux could not start this run.", response.status);
      if (response.status === 202) {
        const waiting = queuedResponse.parse(await response.json());
        return {
          waiting: waiting.message,
          link: await messageLink(
            input.kind,
            store,
            appOrigin(),
            "agent",
            agentId,
          ),
          replayed: response.headers.has("Idempotency-Replayed"),
          connected,
        };
      }
      const run = z.object({ id: uuid }).parse(await response.json());
      return {
        runId: run.id,
        link: await messageLink(input.kind, store, appOrigin(), "run", run.id),
        replayed: response.headers.has("Idempotency-Replayed"),
        connected,
      };
    },
    { discordTokenOwner },
  );
}
