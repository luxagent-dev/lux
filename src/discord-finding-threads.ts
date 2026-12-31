import { messageLinks } from "./message-links.ts";
import { screenshotSchema } from "./finding-report.ts";
import { safeText } from "./discord-text.ts";
import { ensure, UserError } from "./domain.ts";
import type { Finding, Run } from "./domain.ts";
import type { PostgresStore } from "./postgres.ts";
import { safeRequest } from "./network.ts";
import { renderDiscordFinding } from "./discord-finding-presentation.ts";
import {
  discordRequest,
  discordNonce,
  sendDiscordOnce,
} from "./discord-messages.ts";
import type { DiscordAttachment } from "./discord-messages.ts";

type Thread = {
  root_id: string | null;
  thread_id: string | null;
  detail_id: string | null;
  created_at: Date;
};
function deliveryState(record: Thread) {
  return record.detail_id
    ? "delivered"
    : record.thread_id
      ? "thread_created"
      : record.root_id
        ? "root_posted"
        : "unposted";
}
// State is derived from saved Discord receipts: unposted -> root -> thread ->
// delivered. Each effect is recovered before retry; no second delivery state.
export async function deliverDiscordFinding(
  store: PostgresStore,
  webhookId: string,
  finding: Finding,
  run: Run,
  destination: {
    channelId: string;
    guildId: string;
    mentionId?: string | null;
    preview?: boolean;
    deadline?: number;
  },
  send: typeof safeRequest = safeRequest,
) {
  ensure(finding.runId === run.id, "Finding belongs to another run.", 409);
  ensure(
    /^\d{15,22}$/.test(destination.channelId) &&
      /^\d{15,22}$/.test(destination.guildId),
    "Invalid Discord destination.",
  );
  const originalSend = send;
  const deadline = destination.deadline ?? Date.now() + 30000;
  send = (target, options) => {
    const remaining = deadline - Date.now();
    ensure(remaining > 0, "Discord finding delivery will resume.", 503);
    return originalSend(target, {
      ...options,
      signal: AbortSignal.any([
        ...(options.signal ? [options.signal] : []),
        AbortSignal.timeout(remaining),
      ]),
    });
  };
  await store.query(
    "INSERT INTO lux_discord_finding_threads(webhook_id,finding_id,owner,run_id) SELECT id,$2,$3,$4 FROM lux_webhooks WHERE id=$1 AND owner=$3 ON CONFLICT DO NOTHING",
    [webhookId, finding.id, store.owner, run.id],
  );
  const record = (
    await store.query(
      "SELECT * FROM lux_discord_finding_threads WHERE webhook_id=$1 AND finding_id=$2 AND owner=$3",
      [webhookId, finding.id, store.owner],
    )
  ).rows[0] as Thread;
  ensure(record, "Finding delivery is unavailable.", 404);
  const origin = process.env.APP_ORIGIN;
  ensure(origin, "APP_ORIGIN is required.", 503);
  const receipt = (stage: string) =>
    discordNonce(webhookId + ":" + finding.id, stage);
  const options = {
    links: await messageLinks(origin, "discord", store, [
      run.id,
      finding.duplicateOf || finding.id,
    ]),
    preview: destination.preview,
    mentionId: destination.mentionId || undefined,
  };
  if (deliveryState(record) === "unposted") {
    record.root_id = await sendDiscordOnce(
      destination.channelId,
      receipt("finding-summary"),
      record.created_at,
      renderDiscordFinding(finding, run, origin, "summary", options),
      send,
      undefined,
    );
    await store.query(
      "UPDATE lux_discord_finding_threads SET root_id=$3 WHERE webhook_id=$1 AND finding_id=$2",
      [webhookId, finding.id, record.root_id],
    );
  }
  if (deliveryState(record) === "root_posted") {
    try {
      await discordRequest(
        `/channels/${record.root_id}`,
        "GET",
        undefined,
        send,
      );
      record.thread_id = record.root_id;
    } catch (error) {
      if (!(error instanceof UserError) || error.status !== 404) throw error;
      const thread = await discordRequest(
        `/channels/${destination.channelId}/messages/${record.root_id}/threads`,
        "POST",
        {
          name:
            (destination.preview ? "Preview: " : "") +
            safeText(finding.title)
              .replace(/\s+/g, " ")
              .slice(0, destination.preview ? 90 : 100),
          auto_archive_duration: 1440,
        },
        send,
      );
      ensure(
        thread.id === record.root_id,
        "Discord returned an unexpected finding thread.",
        502,
      );
      record.thread_id = record.root_id;
    }
    await store.query(
      "UPDATE lux_discord_finding_threads SET thread_id=$3 WHERE webhook_id=$1 AND finding_id=$2",
      [webhookId, finding.id, record.thread_id],
    );
  }
  if (deliveryState(record) === "thread_created") {
    const image = await findingImage(store, finding);
    const payload = renderDiscordFinding(finding, run, origin, "detail", {
      ...options,
      ...(image ? { imageName: image.name } : {}),
    });
    record.detail_id = await sendDiscordOnce(
      record.thread_id!,
      receipt("finding-detail"),
      record.created_at,
      {
        ...payload,
        ...(image
          ? {
              attachments: [
                {
                  id: 0,
                  filename: image.name,
                  description: "Recorded browser evidence",
                },
              ],
            }
          : {}),
      },
      send,
      undefined,
      image ? [image] : [],
    );
    await store.query(
      "UPDATE lux_discord_finding_threads SET detail_id=$3 WHERE webhook_id=$1 AND finding_id=$2",
      [webhookId, finding.id, record.detail_id],
    );
  }
  return {
    rootId: record.root_id,
    threadId: record.thread_id!,
    detailId: record.detail_id,
    url: `https://discord.com/channels/${destination.guildId}/${record.thread_id}`,
  };
}
async function findingImage(
  store: PostgresStore,
  finding: Finding,
): Promise<DiscordAttachment | undefined> {
  const ids = [...finding.evidenceIds].slice(0, 8);
  const seen = new Set<string>();
  for (let index = 0; index < ids.length && index < 12; index++) {
    const id = ids[index]!;
    if (seen.has(id)) continue;
    seen.add(id);
    try {
      const evidence = await store.get("evidence", id);
      if (evidence.runId !== finding.runId) continue;
      const parsed = screenshotSchema.safeParse(
        evidence.observation.screenshot,
      );
      const screenshot = parsed.success ? parsed.data : undefined;
      if (
        screenshot &&
        ["image/png", "image/jpeg"].includes(screenshot.mediaType)
      ) {
        const data = Buffer.from(screenshot.data, "base64");
        if (data.length <= 256000)
          return {
            name:
              "evidence." +
              (screenshot.mediaType === "image/png" ? "png" : "jpg"),
            data,
            mediaType: screenshot.mediaType,
          };
      }
      for (const match of (evidence.observation.body || "").matchAll(
        /\/workspace\/outputs\/browser\/browser-([a-f0-9-]{36})\.jpg/g,
      ))
        ids.push(match[1]!);
    } catch (error) {
      if (!(error instanceof UserError) || ![404, 410].includes(error.status))
        throw error;
    }
  }
}
