import { createHash } from "node:crypto";
import * as z from "zod";
import { appOrigin } from "./agent-oauth.ts";
import { requireActiveAccount } from "./customer-account.ts";
import { customerRequest } from "./customer-requests.ts";
import { ensure } from "./domain.ts";
import { hostedAPI } from "./hosted-api.ts";
import { personId } from "./identity.ts";
import { database, PostgresStore } from "./postgres.ts";
import { unseal } from "./secrets.ts";

const uuid = z.uuid();
export async function startChatFix(
  input: {
    kind: "slack" | "discord";
    webhookId: string;
    findingId: string;
    userId: string;
    channelId: string;
    workspaceId: string;
    messageId: string;
    sourceWebhookId?: string;
  },
  reviewOnly = false,
) {
  const webhookId = uuid.parse(input.webhookId);
  const findingId = uuid.parse(input.findingId);
  const row = (
    await database().query(
      `SELECT owner,target_box FROM lux_webhooks WHERE id=$1 AND kind=$2 AND oauth_managed=true
       AND connected_user_id=$3 AND
       (CASE WHEN kind='slack' THEN slack_team_id ELSE discord_guild_id END)=$4 AND
       (CASE WHEN kind='slack' THEN slack_channel_id ELSE discord_channel_id END)=$5`,
      [webhookId, input.kind, input.userId, input.workspaceId, input.channelId],
    )
  ).rows[0] as { owner: string; target_box: string } | undefined;
  ensure(
    row,
    "Only the person who connected this channel can start a fix check.",
    403,
  );
  if (personId(row.owner, "local")) await requireActiveAccount(row.owner);
  if (input.kind === "discord") {
    const url = new URL(
      unseal(row.target_box, `${row.owner}:webhook:${webhookId}:target`),
    );
    ensure(
      input.sourceWebhookId &&
        url.pathname.split("/")[3] === input.sourceWebhookId,
      "This control did not come from the connected Lux webhook.",
      403,
    );
  }
  if (reviewOnly) {
    const finding = await new PostgresStore(row.owner).get(
      "finding",
      findingId,
    );
    ensure(
      ["confirmed", "suspected"].includes(finding.status),
      "This finding can't be checked.",
      409,
    );
    return `${appOrigin()}/#finding/${findingId}`;
  }
  const key = `chat_${createHash("sha256")
    .update(JSON.stringify([input.kind, webhookId, findingId, input.messageId]))
    .digest("hex")}`;
  const access = { id: `chat:${webhookId}`, owner: row.owner, scopes: ["run"] };
  const request = new Request(
    `${appOrigin()}/api/v1/findings/${findingId}/verify-fix`,
    {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": key },
      body: "{}",
    },
  );
  const response = await customerRequest(request, access, (value, store) =>
    hostedAPI(value, row.owner, access, store),
  );
  ensure(response.ok, "Lux could not start the fix check.", response.status);
  const run = z.object({ id: uuid }).parse(await response.json());
  return `${appOrigin()}/#run/${run.id}`;
}
