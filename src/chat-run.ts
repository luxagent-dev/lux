import { createHash } from "node:crypto";
import { z } from "zod";
import { appOrigin } from "./agent-oauth.ts";
import { customerRequest } from "./customer-requests.ts";
import { ensure, UserError } from "./domain.ts";
import { hostedAPI } from "./hosted-api.ts";
import { database, PostgresStore } from "./postgres.ts";

const uuid = z.uuid();
export type ChatRunInput = {
  kind: "slack" | "discord";
  userId: string;
  workspaceId: string;
  channelId: string;
  messageId: string;
  text: string;
};

export function requestedAgent(text: string) {
  const value = text
    .trim()
    .replace(/[.!?]+$/, "")
    .trim();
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

export async function startChatRun(
  input: ChatRunInput,
  discordTokenOwner?: string,
) {
  ensure(input.text.length <= 4000, "Request is too long.");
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
  const connectionId = connection[0]?.id || "bot";
  const owner = connection[0]?.owner || discordTokenOwner!;
  const access = {
    id: `chat:${input.kind}:${connectionId}`,
    owner,
    scopes: ["run"],
  };
  const key = `chat_${createHash("sha256")
    .update(JSON.stringify([input.kind, connectionId, input.messageId]))
    .digest("hex")}`;
  const store = new PostgresStore(owner);
  return store.transaction(async () => {
    if (connection.length) {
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
      const run = z.object({ id: uuid }).parse(prior.rows[0]!.response);
      return {
        runId: run.id,
        link: `${appOrigin()}/#run/${run.id}`,
        replayed: true,
        connected: Boolean(connection.length),
      };
    }
    const choice = requestedAgent(input.text);
    const agents = await store.list("agent");
    const matches = agents.filter((agent) =>
      "id" in choice
        ? agent.id === choice.id
        : /^(my app|the app|my site|the site)$/i.test(choice.name)
          ? true
          : agent.name.toLowerCase() === choice.name.toLowerCase(),
    );
    ensure(
      matches.length === 1,
      matches.length
        ? `Choose an agent by name: ${matches
            .slice(0, 5)
            .map((agent) => agent.name)
            .join(", ")}.`
        : `Choose a saved agent in Lux${
            agents.length
              ? `: ${agents
                  .slice(0, 5)
                  .map((agent) => agent.name)
                  .join(", ")}`
              : "."
          }`,
      409,
    );
    const agent = matches[0]!;
    const check = await hostedAPI(
      new Request(`${appOrigin()}/api/v1/agents/${agent.id}/preflight`, {
        method: "POST",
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
    const run = z.object({ id: uuid }).parse(await response.json());
    return {
      runId: run.id,
      link: `${appOrigin()}/#run/${run.id}`,
      replayed: response.headers.has("Idempotency-Replayed"),
      connected: Boolean(connection.length),
    };
  });
}
