import {
  messageLinks,
  mentionsRun,
  type MessageLinks,
} from "./message-links.ts";
import { findingsToShare, sharedFinding } from "./shared-finding.ts";
import { REPORTABLE_FINDING_SQL } from "./bug-suggestions.ts";
import type { Finding } from "./domain.ts";
import { ensure, UserError } from "./domain.ts";
import type { Run } from "./domain.ts";
import { runCost } from "./costs.ts";
import { publicReason } from "./public-reason.ts";
import { safeRequest } from "./network.ts";
import { database, PostgresStore } from "./postgres.ts";
import { unseal } from "./secrets.ts";
import { claimTogether } from "./settled.ts";
import { terminalRun } from "./run-transitions.ts";

type ThreadRow = {
  run_id: string;
  owner: string;
  webhook_id: string;
  root_ts: string | null;
  root_attempted: boolean;
  running_sent: boolean;
  blocked_sent: boolean;
  blocked_attempted: boolean;
  final_sent: boolean;
  final_attempted: boolean;
  version: number;
  attempts: number;
  created_at: Date;
};
type SlackMessage = { ts: string; text: string };
const escapeText = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");

export type SlackRunMessage =
  | { stage: "queued"; run: Run; origin: string }
  | { stage: "running"; run: Run; origin: string }
  | {
      stage: "blocked";
      run: Run;
      origin: string;
      mentionId?: string | null;
    }
  | {
      stage: "final";
      run: Run;
      origin: string;
      mentionId?: string | null;
      findings: Finding[];
      cost: { totalEstimatedMicros: number; meteringUnknown: boolean };
    };

// The text of each run-thread message. Delivery and the screen inventory share it.
export function slackRunMessage(
  message: SlackRunMessage,
  links?: MessageLinks,
) {
  const { run } = message;
  const base = message.origin.replace(/\/$/, "");
  const link = links?.url("run", run.id) ?? `${base}/#run/${run.id}`;
  const name = escapeText(run.snapshot.agent.name);
  if (message.stage === "queued" || message.stage === "running")
    return `<${link}|${message.stage === "queued" ? "Queued" : "Running"}: ${name}>`;
  if (message.stage === "blocked")
    return `${message.mentionId ? `<@${message.mentionId}>\n` : ""}Blocked: ${name}\n${link}\n${escapeText(publicReason(run) || "Open the run for details.")}`;
  const { findings, cost } = message;
  const reason = publicReason(run);
  const mention =
    (run.state === "failed" || findings.length) && message.mentionId
      ? `<@${message.mentionId}>\n`
      : "";
  const minutes = Math.max(
    0,
    Math.round(
      (new Date(run.updatedAt || Date.now()).getTime() -
        new Date(run.createdAt).getTime()) /
        60000,
    ),
  );
  const findingLines = findings
    .slice(0, 8)
    .map(
      (finding) =>
        `<${links?.url("finding", finding.duplicateOf || finding.id) ?? `${base}/#finding/${finding.duplicateOf || finding.id}`}|${escapeText(finding.title)}>${finding.impact && finding.suggestedFix ? `\n${escapeText(finding.impact)}\nSuggested fix: ${escapeText(finding.suggestedFix)}` : ""}`,
    );
  return [
    `${mention}Run result: ${run.state === "failed" ? "Failed" : run.state === "stopped" ? "Stopped" : "Completed"} — ${name}`,
    link,
    run.snapshot.agent.mode === "vanilla"
      ? `${findings.length} suggested ${findings.length === 1 ? "fix" : "fixes"}.`
      : `${run.actions} actions · ${minutes} min · ${findings.length} confirmed ${findings.length === 1 ? "bug" : "bugs"}${cost.meteringUnknown ? "" : ` · about $${(cost.totalEstimatedMicros / 1_000_000).toFixed(2)}`}`,
    ...findingLines,
    ...(findings.length > findingLines.length
      ? [`${findings.length - findingLines.length} more bugs are in the run.`]
      : []),
    ...(reason ? [escapeText(reason)] : []),
  ].join("\n");
}

export async function queueSlackRunThread(
  store: PostgresStore,
  run: Run,
  created = false,
) {
  if (
    run.source !== "slack" &&
    !run.snapshot.agent.notificationEvents?.includes("run.thread")
  )
    return;
  if (created) {
    await store.query(
      `INSERT INTO lux_slack_run_threads(run_id,owner,webhook_id)
       SELECT $2,$1,id FROM lux_webhooks WHERE owner=$1 AND kind='slack'
         AND slack_token_box IS NOT NULL AND slack_channel_id IS NOT NULL
         AND ($3::boolean=false OR oauth_managed=true)
       ON CONFLICT(run_id) DO NOTHING`,
      [
        store.owner,
        run.id,
        run.source === "slack" &&
          !run.snapshot.agent.notificationEvents?.includes("run.thread"),
      ],
    );
    return;
  }
  await store.query(
    `UPDATE lux_slack_run_threads SET status='pending',version=version+1,
       attempts=0,next_attempt_at=now(),updated_at=now()
     WHERE run_id=$1 AND owner=$2 AND final_sent=false`,
    [run.id, store.owner],
  );
}

async function request(
  method: string,
  token: string,
  parameters: Record<string, unknown>,
  send: typeof safeRequest,
) {
  const read = method.startsWith("conversations.");
  const target = new URL(`https://slack.com/api/${method}`);
  if (read)
    for (const [key, value] of Object.entries(parameters))
      target.searchParams.set(key, String(value));
  const response = await send(target.toString(), {
    method: read ? "GET" : "POST",
    headers: {
      authorization: `Bearer ${token}`,
      ...(!read ? { "content-type": "application/json" } : {}),
    },
    ...(!read ? { body: JSON.stringify(parameters) } : {}),
    allowLocal: false,
    signal: AbortSignal.timeout(5000),
    maxBytes: 2_000_000,
  });
  if (response.status < 200 || response.status >= 300)
    throw new UserError(`Slack returned HTTP ${response.status}.`, 502);
  const value = JSON.parse(response.bytes.toString()) as Record<
    string,
    unknown
  >;
  if (value.ok !== true)
    throw new UserError(
      `Slack ${method} failed: ${String(value.error || "unknown error")}.`,
      502,
    );
  return value;
}

async function existingMessage(
  paths: string[],
  channel: string,
  token: string,
  run: Run,
  stage: "root" | "blocked" | "final",
  root: string | null,
  since: Date,
  send: typeof safeRequest,
) {
  const method =
    stage === "root" ? "conversations.history" : "conversations.replies";
  let cursor: string | undefined;
  for (let page = 0; page < 5; page++) {
    const value = await request(
      method,
      token,
      {
        channel,
        limit: 100,
        ...(stage === "root"
          ? { oldest: String(Math.floor(since.getTime() / 1000) - 5) }
          : { ts: root }),
        ...(cursor ? { cursor } : {}),
      },
      send,
    );
    const messages = value.messages as SlackMessage[];
    ensure(Array.isArray(messages), "Slack did not return messages.", 502);
    const prefix =
      stage === "root"
        ? "Queued:"
        : stage === "blocked"
          ? "Blocked:"
          : "Run result:";
    const found = messages.find(
      (message) =>
        mentionsRun(message.text, paths) &&
        (message.text.includes(prefix) ||
          (stage === "root" && message.text.includes("Running:"))),
    );
    if (found) return found.ts;
    cursor = (value.response_metadata as { next_cursor?: string } | undefined)
      ?.next_cursor;
    if (!cursor) return undefined;
  }
  throw new UserError(
    "Slack message history is too busy to recover a run message.",
    503,
  );
}

async function sendOnce(
  store: PostgresStore,
  row: ThreadRow,
  run: Run,
  stage: "root" | "blocked" | "final",
  channel: string,
  token: string,
  text: string,
  root: string | null,
  send: typeof safeRequest,
) {
  const column = `${stage}_attempted`;
  if (row[column as keyof ThreadRow]) {
    const previous = await existingMessage(
      (await messageLinks("", "slack", store, [run.id])).paths("run", run.id),
      channel,
      token,
      run,
      stage,
      root,
      row.created_at,
      send,
    );
    if (previous) return previous;
  } else {
    await store.query(
      `UPDATE lux_slack_run_threads SET ${column}=true WHERE run_id=$1`,
      [run.id],
    );
  }
  const result = await request(
    "chat.postMessage",
    token,
    {
      channel,
      text: text.slice(0, 3900),
      ...(root ? { thread_ts: root, reply_broadcast: false } : {}),
      unfurl_links: false,
      unfurl_media: false,
    },
    send,
  );
  ensure(
    typeof result.ts === "string",
    "Slack did not return a message time ID.",
    502,
  );
  return result.ts;
}

async function processThread(
  store: PostgresStore,
  row: ThreadRow,
  send: typeof safeRequest,
) {
  const run = await store.get("run", row.run_id);
  const origin = process.env.APP_ORIGIN;
  ensure(origin, "APP_ORIGIN is required.", 503);
  const links = await messageLinks(origin, "slack", store, [run.id]);
  const hook = (
    await store.query(
      "SELECT slack_channel_id,slack_token_box,mention_id FROM lux_webhooks WHERE id=$1 AND owner=$2",
      [row.webhook_id, row.owner],
    )
  ).rows[0] as
    | {
        slack_channel_id: string | null;
        slack_token_box: string | null;
        mention_id: string | null;
      }
    | undefined;
  ensure(
    hook?.slack_channel_id && hook.slack_token_box,
    "Reconnect Slack to send run threads.",
    503,
  );
  const channel = hook.slack_channel_id;
  const token = unseal(
    hook.slack_token_box,
    `${row.owner}:webhook:${row.webhook_id}:slack-token`,
  );
  let root = row.root_ts;
  if (!root) {
    root = await sendOnce(
      store,
      row,
      run,
      "root",
      channel,
      token,
      slackRunMessage({ stage: "queued", run, origin }, links),
      null,
      send,
    );
    await store.query(
      "UPDATE lux_slack_run_threads SET root_ts=$2 WHERE run_id=$1",
      [run.id, root],
    );
  }
  if (
    !row.running_sent &&
    [
      "running",
      "verifying",
      "pausing",
      "paused",
      "stopping",
      "cleaning",
    ].includes(run.state)
  ) {
    await request(
      "chat.update",
      token,
      {
        channel,
        ts: root,
        text: slackRunMessage({ stage: "running", run, origin }, links),
      },
      send,
    );
    await store.query(
      "UPDATE lux_slack_run_threads SET running_sent=true WHERE run_id=$1",
      [run.id],
    );
  }
  if (run.state === "blocked" && !row.blocked_sent) {
    await sendOnce(
      store,
      row,
      run,
      "blocked",
      channel,
      token,
      slackRunMessage(
        {
          stage: "blocked",
          run,
          origin,
          mentionId: hook.mention_id,
        },
        links,
      ),
      root,
      send,
    );
    await store.query(
      "UPDATE lux_slack_run_threads SET blocked_sent=true, final_sent=final_sent OR $2 WHERE run_id=$1",
      [run.id, !!run.completedAt],
    );
  }
  if (terminalRun(run.state) && !row.final_sent) {
    const findings = (
      await store.query(
        `SELECT data FROM lux_records WHERE owner=$1 AND kind='finding' AND data->>'runId'=$2 AND ${REPORTABLE_FINDING_SQL} ORDER BY sequence LIMIT 50`,
        [row.owner, run.id],
      )
    ).rows as { data: Finding }[];
    const shown = new Set(
      findings.length
        ? (await findingsToShare(store, run)).map((finding) => finding.id)
        : [],
    );
    const cost = await runCost(store, run);
    await sendOnce(
      store,
      row,
      run,
      "final",
      channel,
      token,
      slackRunMessage(
        {
          stage: "final",
          run,
          origin,
          mentionId: hook.mention_id,
          findings: findings
            .filter(({ data }) => shown.has(data.id))
            .map(({ data }) => sharedFinding(data)),
          cost,
        },
        await messageLinks(origin, "slack", store, [
          run.id,
          ...findings.map(({ data }) => data.duplicateOf || data.id),
        ]),
      ),
      root,
      send,
    );
    await store.query(
      "UPDATE lux_slack_run_threads SET final_sent=true WHERE run_id=$1",
      [run.id],
    );
  }
}

export async function deliverSlackRunThreads(
  limit = 3,
  send: typeof safeRequest = safeRequest,
  deadline = Infinity,
) {
  let delivered = 0;
  const claim = async (busy: string[]) => {
    if (Date.now() >= deadline) return;
    const result = await database().query<ThreadRow>(
      `WITH due AS (SELECT run_id FROM lux_slack_run_threads
       WHERE ((status='pending' AND next_attempt_at<=now()) OR
         (status='sending' AND locked_at<now()-interval '2 minutes'))
         AND NOT webhook_id::text=ANY($1::text[])
       ORDER BY next_attempt_at,created_at FOR UPDATE SKIP LOCKED LIMIT 1)
       UPDATE lux_slack_run_threads t SET status='sending',attempts=attempts+1,
         locked_at=now(),updated_at=now() FROM due WHERE t.run_id=due.run_id RETURNING t.*`,
      [busy],
    );
    return result.rows[0];
  };
  const deliver = async (row: ThreadRow) => {
    let error: string | undefined;
    try {
      await processThread(new PostgresStore(row.owner), row, send);
    } catch (cause) {
      error = cause instanceof Error ? cause.message : "Slack delivery failed.";
    }
    const status = error ? (row.attempts >= 5 ? "failed" : "pending") : "idle";
    await database().query(
      `UPDATE lux_slack_run_threads SET status=CASE WHEN version=$2 THEN $3 ELSE 'pending' END,
         next_attempt_at=CASE WHEN version=$2 THEN now()+($4::int*interval '1 second') ELSE now() END,
         locked_at=NULL,last_error=$5,updated_at=now()
       WHERE run_id=$1 AND status='sending'`,
      [
        row.run_id,
        row.version,
        status,
        error ? [60, 300, 1800, 7200][Math.min(row.attempts - 1, 3)] : 0,
        error || null,
      ],
    );
    await database().query(
      "UPDATE lux_webhooks SET last_delivery_at=now(),last_delivery_status=$2,last_error=$3 WHERE id=$1",
      [
        row.webhook_id,
        error ? (status === "failed" ? "failed" : "retrying") : "delivered",
        error || null,
      ],
    );
    if (!error) delivered++;
  };
  // One channel gets its messages in order. Three at once leave database
  // connections for other work.
  await claimTogether(limit, claim, deliver, {
    group: (row) => row.webhook_id,
    atOnce: 3,
  });
  await database().query(
    `DELETE FROM lux_slack_run_threads WHERE run_id IN (
       SELECT run_id FROM lux_slack_run_threads
       WHERE (final_sent=true OR status='failed') AND updated_at<now()-interval '30 days'
       LIMIT 100)`,
  );
  return delivered;
}
