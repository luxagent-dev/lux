import {
  messageLinks,
  mentionsRun,
  type MessageLinks,
} from "./message-links.ts";
import { findingsToShare } from "./shared-finding.ts";
import type { CommandResult, RunReport } from "./discord-commands.ts";
import { REPORTABLE_FINDING_SQL } from "./bug-suggestions.ts";
import type { Activity, Finding } from "./domain.ts";
import { createHash } from "node:crypto";
import { ensure, UserError } from "./domain.ts";
import { log, withLogContext } from "./operational-logs.ts";
import type { Run } from "./domain.ts";
import { safeRequest } from "./network.ts";
import { database, PostgresStore } from "./postgres.ts";
import { discordRunOutcome } from "./discord-run-outcome.ts";
import { displayActivity } from "./activity.ts";
import { renderDiscord } from "./discord-components.ts";
import { recordedRunActivity } from "./discord-run-activity.ts";
import { safeText } from "./discord-text.ts";
import {
  discordRequest as request,
  findDiscordMessage,
} from "./discord-messages.ts";
import { terminalRun } from "./run-transitions.ts";
import { claimTogether } from "./settled.ts";

type ThreadRow = {
  run_id: string;
  owner: string;
  webhook_id: string;
  channel_id: string | null;
  root_id: string | null;
  thread_id: string | null;
  running_sent: boolean;
  blocked_sent: boolean;
  final_sent: boolean;
  version: number;
  attempts: number;
  created_at: Date;
};
const api = "https://discord.com/api/v10";

export async function queueDiscordRunThread(
  store: PostgresStore,
  run: Run,
  created = false,
) {
  if (run.fixCheck || run.nativeCheck) return;
  if (
    run.source !== "discord" &&
    !run.snapshot.agent.notificationEvents?.includes("run.thread")
  )
    return;
  if (created) {
    await store.query(
      `INSERT INTO lux_discord_run_threads(run_id,owner,webhook_id)
       SELECT $2,$1,id FROM lux_webhooks WHERE owner=$1 AND kind='discord'
         AND ($3::boolean=false OR oauth_managed=true)
       ON CONFLICT(run_id) DO NOTHING`,
      [
        store.owner,
        run.id,
        run.source === "discord" &&
          !run.snapshot.agent.notificationEvents?.includes("run.thread"),
      ],
    );
    return;
  }
  await store.query(
    `UPDATE lux_discord_run_threads SET status='pending',version=version+1,
       attempts=0,next_attempt_at=now(),updated_at=now()
     WHERE run_id=$1 AND owner=$2 AND final_sent=false`,
    [run.id, store.owner],
  );
}

export async function discordRunThreadUrl(
  store: PostgresStore,
  runId: string,
  findingId?: string,
) {
  const [result, findingThread] = await Promise.all([
    store.query(
      "SELECT w.discord_guild_id,t.thread_id FROM lux_discord_run_threads t JOIN lux_webhooks w ON w.id=t.webhook_id AND w.owner=t.owner WHERE t.owner=$1 AND (t.run_id=$2 OR t.run_id=(SELECT (COALESCE(data->'nativeCheck'->>'sourceRunId',data->'fixCheck'->>'sourceRunId'))::uuid FROM lux_records WHERE owner=$1 AND kind='run' AND id=$2::uuid)) ORDER BY (t.run_id=$2) DESC LIMIT 1",
      [store.owner, runId],
    ),
    store.query(
      "SELECT w.discord_guild_id,t.thread_id FROM lux_discord_finding_threads t JOIN lux_webhooks w ON w.id=t.webhook_id AND w.owner=t.owner WHERE t.owner=$1 AND t.thread_id IS NOT NULL AND (t.finding_id=COALESCE($3::uuid,(SELECT COALESCE(data->'nativeCheck'->>'findingId',data->'fixCheck'->>'findingId')::uuid FROM lux_records WHERE owner=$1 AND kind='run' AND id=$2)) OR ($3::uuid IS NULL AND t.run_id=$2)) ORDER BY t.created_at DESC LIMIT 1",
      [store.owner, runId, findingId || null],
    ),
  ]);
  const row = findingId
    ? findingThread.rows[0] || result.rows[0]
    : result.rows[0] || findingThread.rows[0];
  return row &&
    /^\d{17,22}$/.test(row.discord_guild_id || "") &&
    /^\d{17,22}$/.test(row.thread_id || "")
    ? `https://discord.com/channels/${row.discord_guild_id}/${row.thread_id}`
    : null;
}

const nonce = (runId: string, stage: string) =>
  createHash("sha256").update(`${runId}:${stage}`).digest("hex").slice(0, 25);

async function existingMessage(
  links: MessageLinks,
  channel: string,
  run: Run,
  stage: string,
  since: Date,
  send: typeof safeRequest,
) {
  const prefix =
    stage === "final"
      ? "Run result:"
      : stage === "blocked"
        ? "Blocked:"
        : "Queued:";
  return findDiscordMessage(
    channel,
    nonce(run.id, stage),
    since,
    send,
    (message) =>
      stage !== "activity" &&
      mentionsRun(message.content || "", links.paths("run", run.id)) &&
      (stage === "final"
        ? message.content.includes(prefix)
        : message.content.startsWith(prefix) ||
          message.content.startsWith(`[${prefix}`) ||
          message.content.includes(`\n${prefix}`)),
  );
}

// The channel message that heads a run thread. Delivery and the screen
// inventory share it.
export function discordRunRootContent(
  stage: "queued" | "running" | "outcome",
  run: Run,
  origin: string,
  findings?: Finding[],
  links?: MessageLinks,
) {
  const link =
    links?.url("run", run.id) ?? `${origin.replace(/\/$/, "")}/#run/${run.id}`;
  const name = safeText(run.snapshot.agent.name)
    .replace(/([\\[\]()])/g, "\\$1")
    .replace(/\s+/g, " ");
  const label =
    stage === "queued"
      ? "Queued"
      : stage === "running"
        ? "Running"
        : discordRunOutcome(run, findings);
  return `[${label}: ${name}](${link})`;
}
export function discordRunRootComponents(
  run: Run,
  origin: string,
  links?: MessageLinks,
) {
  return [
    {
      type: 1,
      components: [
        {
          type: 2,
          style: 5,
          label: "View run",
          url:
            links?.url("run", run.id) ??
            `${origin.replace(/\/$/, "")}/#run/${run.id}`,
        },
      ],
    },
  ];
}

async function sendOnce(
  links: MessageLinks,
  channel: string,
  run: Run,
  stage: string,
  content: string,
  since: Date,
  mention?: string,
  send: typeof safeRequest = safeRequest,
) {
  const previous = await existingMessage(
    links,
    channel,
    run,
    stage,
    since,
    send,
  );
  if (previous) return previous.id;
  const message = await request(
    `/channels/${channel}/messages`,
    "POST",
    {
      content: content.slice(0, 1900),
      ...(stage === "root" ? { flags: 1 << 2 } : {}),
      components: discordRunRootComponents(
        run,
        process.env.APP_ORIGIN || "",
        links,
      ),
      nonce: nonce(run.id, stage),
      enforce_nonce: true,
      allowed_mentions: { parse: [], ...(mention ? { users: [mention] } : {}) },
    },
    send,
  );
  ensure(
    typeof message.id === "string",
    "Discord did not return a message ID.",
    502,
  );
  return message.id;
}

async function sendNativeOnce(
  links: MessageLinks,
  channel: string,
  run: Run,
  stage: string,
  result: CommandResult,
  since: Date,
  origin: string,
  send: typeof safeRequest,
  mention?: string,
) {
  const prior = await existingMessage(links, channel, run, stage, since, send);
  if (prior) return prior.id;
  const message = await request(
    `/channels/${channel}/messages`,
    "POST",
    {
      ...renderDiscord(result, origin, nonce(run.id, stage), links),
      nonce: nonce(run.id, stage),
      enforce_nonce: true,
      allowed_mentions: { parse: [], ...(mention ? { users: [mention] } : {}) },
    },
    send,
  );
  ensure(
    typeof message.id === "string",
    "Discord did not return a message ID.",
    502,
  );
  return message.id;
}
async function threadReport(
  store: PostgresStore,
  run: Run,
  events: Activity[],
): Promise<RunReport> {
  const [findings, coverage, resources, worker] = await Promise.all([
    findingsToShare(store, run),
    store.forRun("coverage", run.id),
    store.forRun("resource", run.id),
    store.query("SELECT state FROM lux_jobs WHERE owner=$1 AND run_id=$2", [
      store.owner,
      run.id,
    ]),
  ]);
  return {
    run,
    events,
    findings,
    coverage,
    resources,
    worker: worker.rows[0] || null,
  };
}

// Compare presentation fields only: Discord assigns component IDs on delivery.
function presentation(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(presentation);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== "id")
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => [key, presentation(item)]),
  );
}
async function updateActivity(
  store: PostgresStore,
  run: Run,
  thread: string,
  since: Date,
  origin: string,
  send: typeof safeRequest,
) {
  const links = await messageLinks(origin, "discord", store, [run.id]);
  const previous = await existingMessage(
    links,
    thread,
    run,
    "activity",
    since,
    send,
  );
  // A reader paging through history keeps their place until they return to Newest.
  const olderPage = (value: unknown): boolean => {
    if (!value || typeof value !== "object") return false;
    const item = value as {
      label?: string;
      disabled?: boolean;
      custom_id?: string;
      components?: unknown[];
    };
    return (
      (item.label === "Newer" &&
        item.disabled !== true &&
        item.custom_id?.startsWith(`lux:activity:${run.id}:`) === true) ||
      !!item.components?.some(olderPage)
    );
  };
  const [events, evidence] = await Promise.all([
    store.forRun("event", run.id),
    // The activity never shows model steps.
    store.forRun("evidence", run.id, false, { trace: false }),
  ]);
  const activity = recordedRunActivity(displayActivity(events, evidence));
  // Empty -> recorded: create history; recorded -> recorded: update unless the
  // reader paged back. Empty history from an older release is removed; a retry
  // after a lost DELETE response discovers its absence before sending again.
  if (!activity.length) {
    if (previous) {
      try {
        await request(
          `/channels/${thread}/messages/${previous.id}`,
          "DELETE",
          undefined,
          send,
        );
      } catch (error) {
        if (!(error instanceof UserError && error.status === 404)) throw error;
      }
    }
    return activity;
  }
  if (previous?.components?.some(olderPage)) return activity;
  const payload = renderDiscord(
    {
      text: "",
      card: {
        kind: "activity",
        run,
        events: activity.slice(0, 8),
        page: 0,
        total: activity.length,
      },
    },
    origin,
    nonce(run.id, "activity"),
    links,
  );
  if (
    previous &&
    JSON.stringify(presentation(previous.components)) ===
      JSON.stringify(presentation(payload.components))
  )
    return activity;
  await request(
    `/channels/${thread}/messages${previous ? `/${previous.id}` : ""}`,
    previous ? "PATCH" : "POST",
    {
      ...payload,
      ...(!previous
        ? { nonce: nonce(run.id, "activity"), enforce_nonce: true }
        : {}),
    },
    send,
  );
  return activity;
}

async function processThread(
  store: PostgresStore,
  row: ThreadRow,
  send: typeof safeRequest,
) {
  const run = await store.get("run", row.run_id);
  const origin = process.env.APP_ORIGIN;
  ensure(origin, "APP_ORIGIN is required.", 503);
  const links = await messageLinks(origin, "discord", store, [
    run.id,
    run.agentId,
  ]);
  const hook = (
    await store.query(
      "SELECT discord_channel_id,mention_id,target_box FROM lux_webhooks WHERE id=$1 AND owner=$2",
      [row.webhook_id, row.owner],
    )
  ).rows[0] as
    | {
        discord_channel_id: string | null;
        mention_id: string | null;
        target_box: string;
      }
    | undefined;
  ensure(hook, "Discord connection was removed.", 404);
  let channel = row.channel_id || hook.discord_channel_id;
  if (!channel) {
    const { unseal } = await import("./secrets.ts");
    const url = unseal(
      hook.target_box,
      `${row.owner}:webhook:${row.webhook_id}:target`,
    );
    const response = await send(url, {
      allowLocal: false,
      signal: AbortSignal.timeout(10000),
      maxBytes: 10000,
    });
    ensure(
      response.status === 200,
      "Discord could not read the connected channel.",
      502,
    );
    const data = JSON.parse(response.bytes.toString()) as {
      channel_id?: string;
    };
    ensure(
      data.channel_id && /^\d{15,22}$/.test(data.channel_id),
      "Discord did not return a channel ID.",
      502,
    );
    channel = data.channel_id;
    await store.query(
      "UPDATE lux_discord_run_threads SET channel_id=$2 WHERE run_id=$1",
      [run.id, channel],
    );
  }
  let root = row.root_id;
  if (!root) {
    root = await sendOnce(
      links,
      channel,
      run,
      "root",
      discordRunRootContent("queued", run, origin, undefined, links),
      row.created_at,
      undefined,
      send,
    );
    await store.query(
      "UPDATE lux_discord_run_threads SET root_id=$2 WHERE run_id=$1",
      [run.id, root],
    );
  }
  let thread = row.thread_id;
  if (!thread) {
    const existing = await send(`${api}/channels/${root}`, {
      headers: { authorization: `Bot ${process.env.DISCORD_BOT_TOKEN || ""}` },
      allowLocal: false,
      signal: AbortSignal.timeout(10000),
      maxBytes: 10000,
    });
    if (existing.status === 200) thread = root;
    else if (existing.status === 404) {
      const created = await request(
        `/channels/${channel}/messages/${root}/threads`,
        "POST",
        {
          name: `Lux run: ${run.snapshot.agent.name}`.slice(0, 100),
          auto_archive_duration: 1440,
        },
        send,
      );
      ensure(
        typeof created.id === "string",
        "Discord did not return a thread ID.",
        502,
      );
      thread = created.id;
    } else
      throw new UserError(
        `Discord returned HTTP ${existing.status}.`,
        existing.status,
      );
    await store.query(
      "UPDATE lux_discord_run_threads SET thread_id=$2 WHERE run_id=$1",
      [run.id, thread],
    );
  }
  const activity = await updateActivity(
    store,
    run,
    thread,
    row.created_at,
    origin,
    send,
  );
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
      `/channels/${channel}/messages/${root}`,
      "PATCH",
      {
        content: discordRunRootContent(
          "running",
          run,
          origin,
          undefined,
          links,
        ),
        flags: 1 << 2,
        allowed_mentions: { parse: [] },
      },
      send,
    );
    await store.query(
      "UPDATE lux_discord_run_threads SET running_sent=true WHERE run_id=$1",
      [run.id],
    );
  }
  if (run.state === "blocked" && !row.blocked_sent) {
    const report = await threadReport(store, run, activity);
    await request(
      `/channels/${channel}/messages/${root}`,
      "PATCH",
      {
        content: discordRunRootContent(
          "outcome",
          run,
          origin,
          report.findings,
          links,
        ),
        flags: 1 << 2,
        allowed_mentions: { parse: [] },
      },
      send,
    );
    const mention = hook.mention_id || undefined;
    await sendNativeOnce(
      await messageLinks(origin, "discord", store, [
        run.id,
        run.agentId,
        ...report.findings.map((item) => item.duplicateOf || item.id),
      ]),
      thread,
      run,
      "blocked",
      { text: "", card: { kind: "run", run, report, mention } },
      row.created_at,
      origin,
      send,
      mention,
    );
    await store.query(
      "UPDATE lux_discord_run_threads SET blocked_sent=true, final_sent=final_sent OR $2 WHERE run_id=$1",
      [run.id, !!run.completedAt],
    );
  }
  if (terminalRun(run.state) && !row.final_sent) {
    const findings = (
      await store.query(
        `SELECT data,count(*) OVER() AS total FROM lux_records WHERE owner=$1 AND kind='finding' AND data->>'runId'=$2 AND ${REPORTABLE_FINDING_SQL} ORDER BY sequence LIMIT 1`,
        [row.owner, run.id],
      )
    ).rows as { data: Finding; total: string }[];
    const mention =
      run.state === "failed" || findings.length
        ? hook.mention_id || undefined
        : undefined;
    const report = await threadReport(store, run, activity);
    await request(
      `/channels/${channel}/messages/${root}`,
      "PATCH",
      {
        content: discordRunRootContent(
          "outcome",
          run,
          origin,
          report.findings,
          links,
        ),
        flags: 1 << 2,
        allowed_mentions: { parse: [] },
      },
      send,
    );
    await sendNativeOnce(
      await messageLinks(origin, "discord", store, [
        run.id,
        run.agentId,
        ...report.findings.map((item) => item.duplicateOf || item.id),
      ]),
      thread,
      run,
      "final",
      {
        text: "",
        card: {
          kind: "run",
          run,
          report,
          ...(run.state === "failed" ? { mention } : {}),
        },
      },
      row.created_at,
      origin,
      send,
      run.state === "failed" ? mention : undefined,
    );
    await store.query(
      "UPDATE lux_discord_run_threads SET final_sent=true WHERE run_id=$1",
      [run.id],
    );
  }
}

export async function deliverDiscordRunThreads(
  limit = 3,
  send: typeof safeRequest = safeRequest,
  deadline = Infinity,
) {
  let delivered = 0;
  const claim = async (busy: string[]) => {
    if (Date.now() >= deadline) return;
    const result = await database().query<ThreadRow>(
      `WITH due AS (SELECT run_id FROM lux_discord_run_threads
       WHERE ((status='pending' AND next_attempt_at<=now()) OR
         (status='sending' AND locked_at<now()-interval '2 minutes'))
         AND NOT webhook_id::text=ANY($1::text[])
       ORDER BY next_attempt_at,created_at FOR UPDATE SKIP LOCKED LIMIT 1)
       UPDATE lux_discord_run_threads t SET status='sending',attempts=attempts+1,
         locked_at=now(),updated_at=now() FROM due WHERE t.run_id=due.run_id RETURNING t.*`,
      [busy],
    );
    return result.rows[0];
  };
  const deliver = async (row: ThreadRow) => {
    let error: string | undefined;
    let failure: unknown;
    try {
      await processThread(new PostgresStore(row.owner), row, send);
    } catch (cause) {
      failure = cause;
      error =
        cause instanceof Error ? cause.message : "Discord delivery failed.";
    }
    const status = error ? (row.attempts >= 5 ? "failed" : "pending") : "idle";
    if (status === "failed")
      withLogContext({ owner: row.owner, runId: row.run_id }, () =>
        log.warn("Discord run thread could not be updated", failure),
      );
    await database().query(
      `UPDATE lux_discord_run_threads SET status=CASE WHEN version=$2 THEN $3 ELSE 'pending' END,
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
    `DELETE FROM lux_discord_run_threads WHERE run_id IN (
       SELECT run_id FROM lux_discord_run_threads
       WHERE (final_sent=true OR status='failed') AND updated_at<now()-interval '30 days'
       LIMIT 100)`,
  );
  return delivered;
}
