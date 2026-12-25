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

export async function chatAccount(
  input: ChatRunInput,
  discordTokenOwner?: string,
) {
  const connection = (
    await database().query(
      `SELECT id,owner FROM lux_webhooks WHERE kind=$1 AND oauth_managed=true
       AND (kind<>'slack' OR slack_mentions_enabled=true)
       AND connected_user_id=$2 AND
       (CASE WHEN kind='slack' THEN slack_team_id ELSE discord_guild_id END)=$3 AND
       (CASE WHEN kind='slack' THEN slack_channel_id ELSE discord_channel_id END)=$4`,
      [input.kind, input.userId, input.workspaceId, input.channelId],
    )
  ).rows as { id: string; owner: string }[];
  ensure(
    connection.length <= 1,
    "This channel has more than one Lux connection.",
    409,
  );
  ensure(
    connection.length || (input.kind === "discord" && discordTokenOwner),
    "Connect this channel to your Lux account first.",
    403,
  );
  if (connection.length && discordTokenOwner)
    ensure(
      connection[0]!.owner === discordTokenOwner,
      "Discord is connected to a different Lux account.",
      403,
    );
  const owner = connection[0]?.owner || discordTokenOwner!;
  if (personId(owner, "local")) await requireActiveAccount(owner);
  return {
    connectionId: connection[0]?.id || "bot",
    owner,
    connected: Boolean(connection.length),
  };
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
  const { owner } = await chatAccount(input, discordTokenOwner);
  const store = new PostgresStore(owner);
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
  const byProject = new Map(projects.map((project) => [project.id, project]));
  const options = selected.map((agent) =>
    chatAgentOption(agent, byProject.get(agent.projectId)!),
  );
  return options.length === 1
    ? { kind: "preview" as const, agent: options[0]! }
    : { kind: "choices" as const, agents: options, more: matches.length > 25 };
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
  const { connectionId, owner, connected } = await chatAccount(
    input,
    discordTokenOwner,
  );
  const automation = await workspaceAutomationAccess(new PostgresStore(owner));
  const access = {
    ...automation,
    id: `chat:${input.kind}:${connectionId}`,
    owner,
    scopes: ["run"],
  };
  const key = `chat_${createHash("sha256")
    .update(JSON.stringify([input.kind, connectionId, input.messageId]))
    .digest("hex")}`;
  const store = new PostgresStore(owner);
  return store.transaction(async () => {
    if (connected) {
      const current = await store.query(
        "SELECT id FROM lux_webhooks WHERE id=$1 AND owner=$2 AND oauth_managed=true AND connected_user_id=$3",
        [connectionId, owner, input.userId],
      );
      ensure(
        current.rowCount === 1,
        "This channel is no longer connected to Lux.",
        403,
      );
    }
    const prior = await store.query(
      "SELECT response FROM lux_customer_requests WHERE owner=$1 AND request_key=$2",
      [owner, key],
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
          link: `${appOrigin()}/#agent/${agentId}`,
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
        link: `${appOrigin()}/#run/${run.id}`,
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
        link: `${appOrigin()}/#agent/${agentId}`,
        replayed: response.headers.has("Idempotency-Replayed"),
        connected,
      };
    }
    const run = z.object({ id: uuid }).parse(await response.json());
    return {
      runId: run.id,
      link: `${appOrigin()}/#run/${run.id}`,
      replayed: response.headers.has("Idempotency-Replayed"),
      connected,
    };
  });
}
