import { messageLink } from "./message-links.ts";
import { createHash } from "node:crypto";
import * as z from "zod";
import { appOrigin } from "./agent-oauth.ts";
import { customerRequest } from "./customer-requests.ts";
import { ensure } from "./domain.ts";
import { hostedAPI } from "./hosted-api.ts";
import { withChatRequest } from "./chat-run.ts";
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
  const key = `chat_${createHash("sha256")
    .update(JSON.stringify([input.kind, webhookId, findingId, input.messageId]))
    .digest("hex")}`;
  const request = reviewOnly
    ? new Request(`${appOrigin()}/api/v1/findings/${findingId}/verify-fix`)
    : new Request(`${appOrigin()}/api/v1/findings/${findingId}/verify-fix`, {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": key },
        body: "{}",
      });
  return withChatRequest(
    input,
    request,
    async (store, access) => {
      if (input.kind === "discord") {
        const row = (
          await store.query(
            "SELECT target_box FROM lux_webhooks WHERE owner=$1 AND id=$2",
            [store.owner, webhookId],
          )
        ).rows[0]!;
        const url = new URL(
          unseal(row.target_box, `${store.owner}:webhook:${webhookId}:target`),
        );
        ensure(
          input.sourceWebhookId &&
            url.pathname.split("/")[3] === input.sourceWebhookId,
          "This control did not come from the connected Lux webhook.",
          403,
        );
      }
      if (reviewOnly) {
        const finding = await store.get("finding", findingId);
        ensure(
          ["confirmed", "suspected"].includes(finding.status),
          "This finding can't be checked.",
          409,
        );
        return await messageLink(
          input.kind,
          store,
          appOrigin(),
          "finding",
          findingId,
        );
      }
      const response = await customerRequest(
        request,
        access,
        (value, shared) => hostedAPI(value, store.owner, access, shared),
        store,
      );
      ensure(
        response.ok,
        "Lux could not start the fix check.",
        response.status,
      );
      const run = z.object({ id: uuid }).parse(await response.json());
      return await messageLink(input.kind, store, appOrigin(), "run", run.id);
    },
    { webhookId },
  );
}
