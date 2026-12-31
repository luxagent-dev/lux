import { openPrivateRepository } from "./private-repositories.ts";
import { sharedFinding } from "./shared-finding.ts";
import { removedOwner } from "./administrator-conditions.ts";
import { messageLink } from "./message-links.ts";
import { currentWorkspaceRequest } from "./workspace-request.ts";
import { requireAccountNotDeleted } from "./account-status.ts";
import { plannedScheduleStop } from "./agent-status.ts";
import { publicScheduleSummary, scheduleSummary } from "./public-reason.ts";
import { wantsBugAlerts } from "./bug-alerts.ts";
import { isSecondCheck } from "./fix-check.ts";
import { findingSnoozedUntil } from "./finding-snooze.ts";
import { regressionOutcome } from "./regression-result.ts";
import { createHmac, randomUUID } from "node:crypto";
import * as z from "zod";
import { ensure, UserError } from "./domain.ts";
import { log, withLogContext } from "./operational-logs.ts";
import type { Agent, Finding, Run } from "./domain.ts";
import { emailAvailable, emailRequest, type EmailMessage } from "./email.ts";
import { safeRequest } from "./network.ts";
import { PostgresStore, database } from "./postgres.ts";
import { claimTogether } from "./settled.ts";
import { recipientLink, recipientUnsubscribeLink } from "./alert-recipients.ts";
import { deliverDiscordFinding } from "./discord-finding-threads.ts";
import { renderDiscordFindingSummary } from "./discord-finding-presentation.ts";
import { localRuntime } from "./runtime.ts";
import { seal, unseal } from "./secrets.ts";
import { terminalRun } from "./run-transitions.ts";
import { DELIVERY_ATTEMPTS, deliveryRetrySeconds } from "./delivery-retry.ts";

const endpoint = z.string().trim().url().max(2048);
export const webhookInputSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("automation"),
      url: endpoint,
      secret: z.string().trim().min(16).max(512),
    })
    .strict(),
  z
    .object({
      kind: z.literal("github"),
      repository: z
        .string()
        .trim()
        .regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/)
        .max(200),
      token: z.string().trim().min(20).max(512),
    })
    .strict(),
  z.object({ kind: z.literal("slack"), url: endpoint }).strict(),
  z.object({ kind: z.literal("discord"), url: endpoint }).strict(),
  // The recipient is always the account's verified sign-in email, never input.
  z.object({ kind: z.literal("email") }).strict(),
]);
export type WebhookKind = z.infer<typeof webhookInputSchema>["kind"];
export const webhookMentionSchema = z
  .object({
    mentionId: z.string().trim().nullable(),
    kind: z.enum(["automation", "github", "slack", "discord"]).optional(),
  })
  .strict();

type WebhookRow = {
  id: string;
  owner: string;
  // A recipient is another person who confirmed their address. See
  // alert-recipients.ts; destination settings never list or change them.
  kind: WebhookKind | "recipient";
  target_box: string;
  secret_box: string | null;
  mention_id: string | null;
  connected_user_id: string | null;
  channel_name: string | null;
  workspace_name: string | null;
  configuration_url: string | null;
  oauth_managed: boolean;
  discord_channel_id: string | null;
  discord_guild_id: string | null;
  slack_team_id: string | null;
  slack_channel_id: string | null;
  slack_token_box: string | null;
  slack_mentions_enabled: boolean;
  connected_actor: string | null;
};
type DeliveryRow = {
  id: string;
  owner: string;
  webhook_id: string;
  finding_id: string | null;
  event_type:
    | "run.failed"
    | "schedule.completed"
    | "cost.threshold"
    | "finding.not_reproduced"
    | null;
  event_payload: {
    summary: string;
    findingId?: string;
    run?: { id: string };
    agent?: { id: string; name: string };
    project?: { id: string; name: string };
    cost?: { month: string; thresholdCents: number; estimatedMicros: number };
  } | null;
  attempts: number;
  created_at: Date | string;
};
export type WebhookStatus = {
  configured: boolean;
  kind?: WebhookKind;
  target?: string;
  mentionId?: string;
  canMentionMe?: boolean;
  mentionsMe?: boolean;
  channelName?: string;
  workspaceName?: string;
  configurationUrl?: string;
  oauthManaged?: boolean;
  needsReconnect?: boolean;
  // Bugs still post to the channel, but Lux refuses commands from it: it does
  // not know who connected it, that person left the company, or the company
  // requires single sign-on.
  commandsStopped?: "unknown" | "left" | "billing" | "sso";
  updatedAt?: string;
  lastDeliveryAt?: string;
  lastDeliveryStatus?: "retrying" | "delivered" | "failed";
  lastError?: string;
};

function validTarget(kind: WebhookKind, value: string) {
  const url = new URL(value);
  ensure(!url.username && !url.password && !url.hash, "Invalid webhook URL.");
  if (kind === "slack")
    ensure(
      url.protocol === "https:" &&
        ["hooks.slack.com", "hooks.slack-gov.com"].includes(url.hostname) &&
        /^\/services\/[^/]+\/[^/]+\/[^/]+$/.test(url.pathname),
      "Use a Slack incoming webhook URL.",
    );
  else if (kind === "discord")
    ensure(
      url.protocol === "https:" &&
        ["discord.com", "discordapp.com"].includes(url.hostname) &&
        /^\/api\/webhooks\/[^/]+\/[^/]+$/.test(url.pathname),
      "Use a Discord incoming webhook URL.",
    );
  else
    ensure(
      url.protocol === "https:" ||
        (localRuntime() &&
          url.protocol === "http:" &&
          (url.hostname === "localhost" ||
            url.hostname === "[::1]" ||
            url.hostname.startsWith("127."))),
      "Webhook URLs must use HTTPS.",
    );
  return url.toString();
}

// Alert emails each day: one account, and other people across all of Lux.
const DAILY_EMAIL_LIMIT = 50;
const DAILY_RECIPIENT_EMAIL_LIMIT = 500;

export function emailAlertStatus(address?: string) {
  return emailAvailable()
    ? { available: true, ...(address ? { address } : {}) }
    : { available: false };
}

function webhookValues(input: unknown, recipient?: string) {
  const value = webhookInputSchema.parse(input);
  if (value.kind === "email") {
    ensure(
      emailAvailable(),
      "Email alerts are not set up on this Lux instance.",
      503,
    );
    ensure(recipient, "Verify your sign-in email to get email alerts.", 403);
    return {
      kind: value.kind,
      target: `mailto:${z.string().email().parse(recipient)}`,
      secret: undefined,
    };
  }
  if (value.kind === "github")
    return {
      kind: value.kind,
      target: `https://api.github.com/repos/${value.repository}/dispatches`,
      secret: value.token,
    };
  return {
    kind: value.kind,
    target: validTarget(value.kind, value.url),
    secret: value.kind === "automation" ? value.secret : undefined,
  };
}

const context = (row: Pick<WebhookRow, "owner" | "id">, field: string) =>
  `${row.owner}:webhook:${row.id}:${field}`;

function displayTarget(kind: WebhookKind, target: string) {
  const url = new URL(target);
  if (kind === "email") return url.pathname;
  if (kind === "github")
    return decodeURIComponent(
      url.pathname.replace(/^\/repos\//, "").replace(/\/dispatches$/, ""),
    );
  return url.host;
}

type StatusRow = WebhookRow & {
  kind: WebhookKind;
  updated_at: Date | string;
  last_delivery_at: Date | string | null;
  last_delivery_status: WebhookStatus["lastDeliveryStatus"] | null;
  last_error: string | null;
  sso_required: boolean;
  connector_role: string | null;
};

function commandsStopped(row: StatusRow): WebhookStatus["commandsStopped"] {
  if (!row.oauth_managed || !["slack", "discord"].includes(row.kind)) return;
  if (!row.owner.startsWith("workspace:")) return;
  if (row.sso_required) return "sso";
  if (!row.connected_actor) return "unknown";
  if (!row.connector_role) return "left";
  if (row.connector_role === "billing") return "billing";
}

function statusFromRow(row: StatusRow): WebhookStatus {
  const stopped = commandsStopped(row);
  return {
    configured: true,
    kind: row.kind,
    target: displayTarget(
      row.kind,
      unseal(row.target_box, context(row, "target")),
    ),
    ...(row.mention_id ? { mentionId: row.mention_id } : {}),
    ...(row.connected_user_id
      ? {
          canMentionMe: true,
          mentionsMe: row.mention_id === row.connected_user_id,
        }
      : {}),
    ...(row.channel_name ? { channelName: row.channel_name } : {}),
    ...(row.workspace_name ? { workspaceName: row.workspace_name } : {}),
    ...(row.configuration_url
      ? { configurationUrl: row.configuration_url }
      : {}),
    ...(row.oauth_managed ? { oauthManaged: true } : {}),
    ...(row.kind === "slack" &&
    (!row.oauth_managed ||
      !row.slack_team_id ||
      !row.slack_channel_id ||
      !row.slack_token_box ||
      !row.slack_mentions_enabled)
      ? { needsReconnect: true }
      : {}),
    // Reconnecting does not help a company that requires single sign-on.
    ...(stopped ? { commandsStopped: stopped } : {}),
    ...(stopped && stopped !== "sso" ? { needsReconnect: true } : {}),
    updatedAt: new Date(row.updated_at).toISOString(),
    ...(row.last_delivery_at
      ? { lastDeliveryAt: new Date(row.last_delivery_at).toISOString() }
      : {}),
    ...(row.last_delivery_status
      ? { lastDeliveryStatus: row.last_delivery_status }
      : {}),
    ...(row.last_error ? { lastError: row.last_error } : {}),
  };
}

export async function listWebhooks(
  store: PostgresStore,
): Promise<WebhookStatus[]> {
  const rows = (
    await store.query(
      `SELECT w.*,
         EXISTS(SELECT 1 FROM lux_workspace_sso s
           WHERE s.owner=w.owner AND s.required_since IS NOT NULL) AS sso_required,
         (SELECT m.role FROM lux_workspace_members m
           WHERE m.owner=w.owner AND m.actor=w.connected_actor AND m.revoked_at IS NULL) AS connector_role
       FROM lux_webhooks w WHERE w.owner=$1 AND w.kind<>'recipient' ORDER BY w.kind`,
      [store.owner],
    )
  ).rows as StatusRow[];
  return rows.map(statusFromRow);
}

export async function webhookStatus(
  store: PostgresStore,
): Promise<WebhookStatus> {
  return (await listWebhooks(store))[0] ?? { configured: false };
}

type ConnectedDetails = {
  channelName: string;
  workspaceName: string;
  connectedUserId: string;
  configurationUrl?: string;
  mentionMe: boolean;
  channelId?: string;
  guildId?: string;
  teamId?: string;
  botToken?: string;
};

async function replaceWebhook(
  store: PostgresStore,
  value: ReturnType<typeof webhookValues>,
  details?: ConnectedDetails,
) {
  await requireAccountNotDeleted(store);
  const workspace = currentWorkspaceRequest();
  const connectedActor = details
    ? store.owner.startsWith("workspace:")
      ? workspace?.owner === store.owner &&
        workspace.company &&
        !workspace.serviceAccountId
        ? workspace.actor
        : null
      : store.owner
    : null;
  ensure(!details || connectedActor, "Sign in to connect this channel.", 403);
  if (value.kind === "discord") {
    const previous = (
      await store.query(
        "SELECT * FROM lux_webhooks WHERE owner=$1 AND kind='discord'",
        [store.owner],
      )
    ).rows[0] as WebhookRow | undefined;
    if (
      previous &&
      !details &&
      unseal(previous.target_box, context(previous, "target")) === value.target
    )
      return (await listWebhooks(store)).find((row) => row.kind === "discord")!;
    if (previous?.oauth_managed) await removeManagedDiscordWebhook(previous);
  }
  const id = randomUUID();
  return store.transaction(async () => {
    await requireAccountNotDeleted(store);
    await store.query(
      "DELETE FROM lux_webhook_deliveries WHERE owner=$1 AND webhook_id IN (SELECT id FROM lux_webhooks WHERE owner=$1 AND kind=$2)",
      [store.owner, value.kind],
    );
    await store.query("DELETE FROM lux_webhooks WHERE owner=$1 AND kind=$2", [
      store.owner,
      value.kind,
    ]);
    await store.query(
      `INSERT INTO lux_webhooks
       (id,owner,kind,target_box,secret_box,channel_name,workspace_name,
        connected_user_id,configuration_url,oauth_managed,mention_id,
        discord_channel_id,discord_guild_id,slack_team_id,slack_channel_id,slack_token_box,
        slack_mentions_enabled,connected_actor)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
      [
        id,
        store.owner,
        value.kind,
        seal(value.target, `${store.owner}:webhook:${id}:target`),
        value.secret
          ? seal(value.secret, `${store.owner}:webhook:${id}:secret`)
          : null,
        details?.channelName ?? null,
        details?.workspaceName ?? null,
        details?.connectedUserId ?? null,
        details?.configurationUrl ?? null,
        Boolean(details),
        details?.mentionMe ? details.connectedUserId : null,
        value.kind === "discord" ? (details?.channelId ?? null) : null,
        value.kind === "discord" ? (details?.guildId ?? null) : null,
        details?.teamId ?? null,
        value.kind === "slack" ? (details?.channelId ?? null) : null,
        details?.botToken
          ? seal(details.botToken, `${store.owner}:webhook:${id}:slack-token`)
          : null,
        value.kind === "slack" && Boolean(details?.botToken),
        connectedActor,
      ],
    );
    return (await listWebhooks(store)).find((row) => row.kind === value.kind)!;
  });
}

export async function saveWebhook(
  store: PostgresStore,
  input: unknown,
  recipient?: string,
) {
  return replaceWebhook(store, webhookValues(input, recipient));
}

export async function saveConnectedWebhook(
  store: PostgresStore,
  kind: "slack" | "discord",
  url: string,
  details: ConnectedDetails,
) {
  ensure(details.channelName.length <= 200, "Invalid channel name.");
  ensure(details.workspaceName.length <= 200, "Invalid workspace name.");
  ensure(
    kind === "slack"
      ? /^[UW][A-Z0-9]{2,31}$/.test(details.connectedUserId)
      : /^\d{15,22}$/.test(details.connectedUserId),
    "Invalid connected user.",
  );
  if (kind === "discord")
    ensure(
      details.channelId &&
        /^\d{15,22}$/.test(details.channelId) &&
        (!details.guildId || /^\d{15,22}$/.test(details.guildId)),
      "Invalid Discord channel.",
    );
  if (kind === "slack")
    ensure(
      details.teamId &&
        /^[A-Z0-9]{2,32}$/.test(details.teamId) &&
        details.channelId &&
        /^[A-Z0-9]{2,32}$/.test(details.channelId),
      "Invalid Slack workspace or channel.",
    );
  if (kind === "slack")
    ensure(
      details.botToken?.startsWith("xoxb-"),
      "Invalid Slack bot token.",
      502,
    );
  return replaceWebhook(store, webhookValues({ kind, url }), details);
}

export async function deleteWebhook(store: PostgresStore, kind?: WebhookKind) {
  if (!kind || kind === "discord") {
    const discord = (
      await store.query(
        "SELECT * FROM lux_webhooks WHERE owner=$1 AND kind='discord'",
        [store.owner],
      )
    ).rows[0] as WebhookRow | undefined;
    if (discord?.oauth_managed) await removeManagedDiscordWebhook(discord);
  }
  return store.transaction(async () => {
    await store.query(
      "DELETE FROM lux_webhook_deliveries WHERE owner=$1 AND webhook_id IN (SELECT id FROM lux_webhooks WHERE owner=$1 AND kind<>'recipient' AND ($2::text IS NULL OR kind=$2))",
      [store.owner, kind ?? null],
    );
    const changed = await store.query(
      "DELETE FROM lux_webhooks WHERE owner=$1 AND kind<>'recipient' AND ($2::text IS NULL OR kind=$2) RETURNING id",
      [store.owner, kind ?? null],
    );
    ensure(changed.rowCount, "Outgoing webhook not found.", 404);
    return { deleted: true };
  });
}

async function removeManagedDiscordWebhook(row: WebhookRow) {
  const url = unseal(row.target_box, context(row, "target"));
  await removeDiscordWebhookUrl(url);
}

export async function removeDiscordWebhookUrl(
  url: string,
  send: typeof safeRequest = safeRequest,
) {
  validTarget("discord", url);
  const response = await send(url, {
    method: "DELETE",
    allowLocal: false,
    signal: AbortSignal.timeout(10000),
    maxBytes: 0,
  });
  ensure(
    response.status === 204 || response.status === 404,
    "Discord could not remove the old webhook. Try again.",
    502,
  );
}

export async function setWebhookMention(store: PostgresStore, input: unknown) {
  const { mentionId, kind } = webhookMentionSchema.parse(input);
  return store.transaction(async () => {
    const rows = (
      await store.query(
        "SELECT id,kind,connected_user_id FROM lux_webhooks WHERE owner=$1 AND kind<>'recipient' AND ($2::text IS NULL OR kind=$2) FOR UPDATE",
        [store.owner, kind ?? null],
      )
    ).rows as Pick<WebhookRow, "id" | "kind" | "connected_user_id">[];
    ensure(kind || rows.length <= 1, "Choose a webhook destination.");
    const row = rows[0];
    ensure(row, "Save an outgoing webhook first.", 404);
    ensure(
      row.kind === "slack" || row.kind === "discord",
      "User mentions require a Slack or Discord webhook.",
    );
    const selectedId = mentionId === "self" ? row.connected_user_id : mentionId;
    ensure(mentionId !== "self" || selectedId, "Connect this account first.");
    if (selectedId)
      ensure(
        row.kind === "slack"
          ? /^[UW][A-Z0-9]{2,31}$/.test(selectedId)
          : /^\d{15,22}$/.test(selectedId),
        `Use a valid ${row.kind === "slack" ? "Slack member" : "Discord user"} ID.`,
      );
    await store.query(
      "UPDATE lux_webhooks SET mention_id=$2,updated_at=now() WHERE id=$1",
      [row.id, selectedId || null],
    );
    return (await listWebhooks(store)).find(
      (saved) => saved.kind === row.kind,
    )!;
  });
}

export async function queueReportedFinding(
  store: PostgresStore,
  finding: Pick<Finding, "id" | "status"> &
    Pick<Partial<Finding>, "regressionOf">,
) {
  if (
    !["confirmed", "suspected"].includes(finding.status) &&
    !finding.regressionOf
  )
    return;
  const saved = await store.get("finding", finding.id);
  if (await findingSnoozedUntil(store, saved)) return;
  const run = await store.get("run", saved.runId);
  await store.query(
    `INSERT INTO lux_webhook_deliveries(id,owner,webhook_id,finding_id)
     SELECT gen_random_uuid(),$1,id,$2 FROM lux_webhooks WHERE owner=$1
       AND ($4::boolean OR (kind='discord' AND EXISTS(SELECT 1 FROM lux_discord_run_threads WHERE run_id=$3 AND webhook_id=lux_webhooks.id)))
       AND (kind<>'recipient' OR EXISTS (
         SELECT 1 FROM lux_alert_recipients r WHERE r.id=lux_webhooks.id AND r.owner=$1
           AND (r.project_ids IS NULL OR $5::uuid=ANY(r.project_ids))))
       AND (kind='discord' OR NOT EXISTS (
         SELECT 1 FROM lux_discord_run_threads WHERE run_id=$3 AND webhook_id=lux_webhooks.id))
       AND NOT EXISTS (
         SELECT 1 FROM lux_slack_run_threads WHERE run_id=$3 AND webhook_id=lux_webhooks.id)
     ON CONFLICT(webhook_id,finding_id) DO NOTHING`,
    [
      store.owner,
      finding.id,
      run.id,
      wantsBugAlerts(run.snapshot.agent.notificationEvents),
      saved.projectId,
    ],
  );
}

async function waitDelivery(store: PostgresStore, id: string, until: string) {
  await store.query(
    "UPDATE lux_webhook_deliveries SET status='pending',attempts=greatest(0,attempts-1),next_attempt_at=$2,locked_at=NULL,updated_at=now() WHERE id=$1",
    [id, until],
  );
}

// The second check could not reproduce a bug. Everyone who was told about the
// bug hears that too; nobody else does.
export async function queueNotReproduced(store: PostgresStore, run: Run) {
  const findingId = (run.nativeCheck || run.fixCheck)?.findingId;
  if (!findingId || run.fixResult?.status !== "fixed") return;
  // A saved regression test can outlive its finding. Its runs must still end.
  const finding = (
    await store.query(
      "SELECT data FROM lux_records WHERE owner=$1 AND kind='finding' AND id::text=$2",
      [store.owner, findingId],
    )
  ).rows[0]?.data as Finding | undefined;
  if (!finding || !isSecondCheck(finding, run)) return;
  if (await findingSnoozedUntil(store, finding)) return;
  await store.query(
    `INSERT INTO lux_webhook_deliveries
      (id,owner,webhook_id,event_type,event_key,event_payload)
     SELECT gen_random_uuid(),$1,webhook_id,'finding.not_reproduced',$2,$3::jsonb
     FROM lux_webhook_deliveries WHERE owner=$1 AND finding_id::text=$2 AND status<>'failed'
       AND NOT EXISTS (
         SELECT 1 FROM lux_run_data_deletions WHERE owner=$1 AND run_id=$4
       )
     ON CONFLICT DO NOTHING`,
    [
      store.owner,
      findingId,
      JSON.stringify({ summary: "", findingId, run: { id: run.id } }),
      finding.runId,
    ],
  );
}

async function queueAgentEvent(
  store: PostgresStore,
  agent: Agent,
  type: "run.failed" | "schedule.completed",
  key: string,
  summary: string,
  run?: Run,
) {
  if (!agent.notificationEvents?.includes(type)) return;
  const project = await store.get("project", agent.projectId);
  await store.query(
    `INSERT INTO lux_webhook_deliveries
      (id,owner,webhook_id,event_type,event_key,event_payload)
     SELECT gen_random_uuid(),$1,id,$2,$3,$4::jsonb FROM lux_webhooks WHERE owner=$1 AND kind<>'recipient'
       AND ($5::uuid IS NULL OR (NOT EXISTS (
         SELECT 1 FROM lux_discord_run_threads WHERE run_id=$5 AND webhook_id=lux_webhooks.id)
         AND NOT EXISTS (
         SELECT 1 FROM lux_slack_run_threads WHERE run_id=$5 AND webhook_id=lux_webhooks.id)))
     ON CONFLICT DO NOTHING`,
    [
      store.owner,
      type,
      key,
      JSON.stringify({
        summary,
        ...(run ? { run: { id: run.id } } : {}),
        agent: { id: agent.id, name: agent.name },
        project: { id: project.id, name: project.name },
      }),
      type === "run.failed" ? (run?.id ?? null) : null,
    ],
  );
}

export async function queueScheduleCompletion(
  store: PostgresStore,
  agent: Agent,
) {
  await queueAgentEvent(
    store,
    agent,
    "schedule.completed",
    `${agent.id}:${agent.updatedAt ?? agent.createdAt}`,
    scheduleSummary(agent.name, agent.scheduleDisabledReason),
  );
}

export async function queueRunNotifications(store: PostgresStore, run: Run) {
  const agentRow = await store.query(
    "SELECT data FROM lux_records WHERE owner=$1 AND kind='agent' AND id=$2",
    [store.owner, run.agentId],
  );
  const agent = agentRow.rows[0]?.data as Agent | undefined;
  if (!agent) return;
  if (
    run.state === "failed" ||
    ((run.snapshot.agent.regression || run.snapshot.agent.nativeRegression) &&
      ["failed", "blocked"].includes(regressionOutcome(run)))
  )
    await queueAgentEvent(
      store,
      agent,
      "run.failed",
      run.id,
      run.snapshot.agent.regression || run.snapshot.agent.nativeRegression
        ? `Regression ${regressionOutcome(run)}: ${agent.name}. Open the run to see the evidence.`
        : `Run failed: ${agent.name}. Open the run to see the error.`,
      run,
    );
  if (
    run.scheduled &&
    terminalRun(run.state) &&
    agent.scheduleDisabledReason &&
    plannedScheduleStop(agent.scheduleDisabledReason)
  )
    await queueScheduleCompletion(store, agent);
}

export async function queueCostAlert(
  store: PostgresStore,
  month: string,
  thresholdCents: number,
  estimatedMicros: number,
  project?: { id: string; name: string },
) {
  await store.query(
    `INSERT INTO lux_webhook_deliveries
      (id,owner,webhook_id,event_type,event_key,event_payload)
     SELECT gen_random_uuid(),$1,id,'cost.threshold',$2,$3::jsonb
     FROM lux_webhooks WHERE owner=$1 AND kind<>'recipient' ON CONFLICT DO NOTHING`,
    [
      store.owner,
      project ? `${month}:${project.id}` : month,
      JSON.stringify({
        ...(project ? { project } : {}),
        summary: `Estimated ${project ? `${project.name} ` : ""}${month} use reached $${(estimatedMicros / 1000000).toFixed(2)}, above your $${(thresholdCents / 100).toFixed(2)} alert threshold.`,
        cost: { month, thresholdCents, estimatedMicros },
      }),
    ],
  );
}

function eventPayload(delivery: DeliveryRow, finding: Finding, run: Run) {
  const origin = process.env.APP_ORIGIN;
  ensure(origin, "APP_ORIGIN is required.", 503);
  return {
    id: delivery.id,
    type: finding.regressionOf
      ? "finding.reopened"
      : finding.status === "suspected"
        ? "finding.suspected"
        : "finding.confirmed",
    createdAt: new Date(delivery.created_at).toISOString(),
    finding: {
      id: finding.duplicateOf || finding.id,
      occurrenceId: finding.id,
      url: `${origin.replace(/\/$/, "")}/#finding/${finding.duplicateOf || finding.id}`,
      title: finding.title,
      severity: finding.severity,
      status: finding.status,
      surface: finding.surface,
      expected: finding.expected,
      basis: finding.basis,
      actual: finding.actual,
      ...(finding.impact ? { impact: finding.impact } : {}),
      ...(finding.suggestedFix ? { suggestedFix: finding.suggestedFix } : {}),
      reproduction: finding.steps,
      verification: finding.verification,
    },
    run: { id: run.id },
    project: {
      id: run.snapshot.project.id,
      name: run.snapshot.project.name,
      origin: run.snapshot.project.origin,
    },
  };
}

function clip(value: string, limit: number) {
  return value.length <= limit ? value : `${value.slice(0, limit - 1)}…`;
}

function slackText(value: string) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

// The bug's own details go out again, so a receiver can match the first alert.
function notReproducedPayload(
  delivery: DeliveryRow,
  finding: Finding,
  run: Run,
) {
  const alert = eventPayload(delivery, finding, run);
  return {
    ...alert,
    type: "finding.not_reproduced" as const,
    run: { id: delivery.event_payload!.run!.id },
  };
}

type AlertEvent =
  | ReturnType<typeof eventPayload>
  | ReturnType<typeof notReproducedPayload>
  | {
      id: string;
      type:
        | "webhook.test"
        | "run.failed"
        | "schedule.completed"
        | "cost.threshold";
      createdAt: string;
      summary?: string;
      run?: { id: string };
      agent?: { id: string; name: string };
      project?: { id: string; name: string };
    };

// One headline for every destination: what happened, the detail line, and
// the Lux page to open.
function alertHeadline(
  event: AlertEvent,
  summary: string,
  destination?: string,
) {
  const origin = process.env.APP_ORIGIN?.replace(/\/$/, "");
  // Short, with no fix or severity: there may be no bug to act on.
  if (event.type === "finding.not_reproduced" && "finding" in event)
    return {
      finding: undefined,
      origin,
      link: event.finding.url,
      title: "Couldn't confirm this bug",
      detail: `${event.finding.title}\nA second agent checked it and didn't see the problem.`,
    };
  const finding = "finding" in event ? event.finding : undefined;
  const link =
    finding?.url ||
    destination ||
    (event.run && origin
      ? `${origin}/#run/${event.run.id}`
      : "agent" in event && event.agent && origin
        ? `${origin}/#agent/${event.agent.id}`
        : undefined);
  const title = finding
    ? event.type === "finding.reopened"
      ? "Bug returned"
      : "Bug found"
    : event.type === "run.failed"
      ? "Run failed"
      : event.type === "schedule.completed"
        ? "Schedule completed"
        : event.type === "cost.threshold"
          ? "Cost alert"
          : "Lux test notification";
  const detail =
    (finding?.impact && finding.suggestedFix
      ? `${finding.title}\n${finding.impact}\nSuggested fix: ${finding.suggestedFix}`
      : finding?.title) ||
    ("summary" in event ? event.summary : undefined) ||
    summary.split("\n")[0] ||
    title;
  return { finding, origin, link, title, detail };
}

function emailAlert(
  event: AlertEvent,
  summary: string,
  to: string,
  destination?: string,
) {
  const { finding, link, title, detail } = alertHeadline(
    event,
    summary,
    destination,
  );
  const name =
    ("finding" in event && event.finding.title) ||
    ("agent" in event && event.agent ? event.agent.name : undefined);
  return {
    to,
    subject: clip(name ? `${title}: ${name}` : title, 200),
    text: [
      clip(detail, 4000),
      finding
        ? [finding.severity, event.project?.name].filter(Boolean).join(" · ")
        : "",
      link ? `Open in Lux: ${link}` : "",
      "You get this email because email alerts are on in Lux. Turn them off in Settings > Connections.",
    ]
      .filter(Boolean)
      .join("\n\n"),
  };
}

// Other people may have no Lux account, so this leaves out the Lux link and
// the steps, and always says how to stop.
function recipientAlert(
  event:
    | ReturnType<typeof eventPayload>
    | ReturnType<typeof notReproducedPayload>,
  to: string,
  token: string,
) {
  const { finding, project } = event;
  const missing = event.type === "finding.not_reproduced";
  return {
    to,
    subject: clip(
      `${missing ? "Couldn't confirm this bug" : event.type === "finding.reopened" ? "Bug returned" : "Bug found"}: ${finding.title}`,
      200,
    ),
    text: [
      clip(finding.title, 300),
      `${finding.severity} · ${project.name}`,
      missing
        ? "A second agent checked it and didn't see the problem."
        : clip(finding.actual, 600),
      `Stop these emails: ${recipientLink(token)}`,
    ].join("\n\n"),
    idempotencyKey: `alert/${event.id}`,
    unsubscribeUrl: recipientUnsubscribeLink(token),
  };
}

export function chatAlert(
  row: Pick<
    WebhookRow,
    | "id"
    | "kind"
    | "oauth_managed"
    | "connected_user_id"
    | "slack_team_id"
    | "slack_channel_id"
  >,
  event: AlertEvent,
  summary: string,
  mention?: string | null,
  destination?: string,
) {
  const { finding, origin, link, title, detail } = alertHeadline(
    event,
    summary,
    destination,
  );
  const canVerify =
    !!finding &&
    (event.type !== "finding.suspected" || !!finding.suggestedFix) &&
    row.oauth_managed &&
    (row.kind === "discord" ||
      (row.kind === "slack" &&
        !!process.env.SLACK_SIGNING_SECRET &&
        !!row.connected_user_id &&
        !!row.slack_team_id &&
        !!row.slack_channel_id));
  if (row.kind === "slack") {
    const blocks: Record<string, unknown>[] = [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: link ? `*<${slackText(link)}|${title}>*` : `*${title}*`,
        },
      },
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: `${mention ? `<@${mention}>\n` : ""}${clip(slackText(detail), 2850)}`,
        },
      },
    ];
    if (finding && !finding.suggestedFix)
      blocks.push({
        type: "context",
        elements: [
          {
            type: "mrkdwn",
            text: clip(
              slackText(
                [finding.severity, event.project?.name]
                  .filter(Boolean)
                  .join(" · "),
              ),
              1900,
            ),
          },
        ],
      });
    if (canVerify)
      blocks.push({
        type: "actions",
        elements: [
          {
            type: "button",
            action_id: "lux_verify_fix",
            text: { type: "plain_text", text: "Verify fix" },
            value: `${row.id}:${finding.id}`,
            visible_to_user_ids: [row.connected_user_id],
            confirm: {
              title: { type: "plain_text", text: "Start a fix check?" },
              text: {
                type: "mrkdwn",
                text: "Lux will start one run and use your account allowance.",
              },
              confirm: { type: "plain_text", text: "Start check" },
              deny: { type: "plain_text", text: "Cancel" },
            },
          },
        ],
      });
    return {
      text: clip(
        `${mention ? `<@${mention}>\n` : ""}${slackText(summary)}`,
        3900,
      ),
      unfurl_links: false,
      unfurl_media: false,
      blocks,
    };
  }
  if (
    row.kind === "discord" &&
    finding &&
    "project" in event &&
    event.project
  ) {
    const summaryPayload = renderDiscordFindingSummary(
      { ...finding, steps: finding.reproduction },
      "origin" in event.project
        ? event.project.origin
        : new URL(finding.surface, origin).origin,
      finding.url,
      { mentionId: mention || undefined },
    );
    return {
      ...summaryPayload,
      username: "Lux",
      avatar_url: origin + "/brand/lux-avatar.png",
    };
  }
  const clean = (value: string) =>
    value.replace(/([\\*_~|`>[\]()])/g, "\\$1").replaceAll("@", "＠");
  const components: Record<string, unknown>[] = [
    {
      type: 10,
      content: `${mention ? `<@${mention}>\n` : ""}**${title}**\n${clean(clip(detail, 1500))}`,
    },
  ];
  if (finding && !finding.suggestedFix)
    components.push({
      type: 10,
      content: clean(
        [finding.severity, event.project?.name].filter(Boolean).join(" · "),
      ),
    });
  const buttons: Record<string, unknown>[] = [];
  if (link)
    buttons.push({ type: 2, style: 5, label: "Open in Lux", url: link });
  if (canVerify)
    buttons.push({
      type: 2,
      style: 1,
      label: "Verify fix",
      custom_id: `lux:alert-verify:${row.id}:${finding.id}`,
    });
  if (buttons.length) components.push({ type: 1, components: buttons });
  return {
    flags: 32768,
    components: [{ type: 17, components }],
    allowed_mentions: { parse: [], ...(mention ? { users: [mention] } : {}) },
  };
}

function webhookRequest(
  row: WebhookRow,
  event: AlertEvent,
  summary: string,
  destination?: string,
) {
  const target = unseal(row.target_box, context(row, "target"));
  const secret = row.secret_box
    ? unseal(row.secret_box, context(row, "secret"))
    : undefined;
  const mention = row.mention_id;
  let body: string;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "user-agent": "Lux-Webhooks/1",
  };
  if (row.kind === "email" || row.kind === "recipient") {
    const address = new URL(target).pathname;
    let message: EmailMessage;
    if (row.kind === "recipient") {
      ensure(secret && "finding" in event, "Notification is invalid.");
      message = recipientAlert(event, address, secret);
    } else message = emailAlert(event, summary, address, destination);
    const request = emailRequest(message);
    ensure(
      Buffer.byteLength(request.body) <= 64000,
      "Webhook payload is too large.",
    );
    return { ...request, headers: { ...headers, ...request.headers } };
  }
  if (row.kind === "github") {
    ensure(secret, "GitHub token is unavailable.");
    body = JSON.stringify({
      event_type: `lux_${event.type.replaceAll(".", "_")}`,
      client_payload: event,
    });
    headers.accept = "application/vnd.github+json";
    headers.authorization = `Bearer ${secret}`;
    headers["x-github-api-version"] = "2022-11-28";
  } else if (row.kind === "slack" || row.kind === "discord")
    body = JSON.stringify(chatAlert(row, event, summary, mention, destination));
  else {
    ensure(secret, "Signing secret is unavailable.");
    body = JSON.stringify(event);
    const timestamp = Math.floor(Date.now() / 1000).toString();
    headers["x-lux-event"] = event.type;
    headers["x-lux-delivery"] = event.id;
    headers["x-lux-timestamp"] = timestamp;
    headers["x-lux-signature"] = `sha256=${createHmac("sha256", secret)
      .update(`${timestamp}.${body}`)
      .digest("hex")}`;
  }
  ensure(Buffer.byteLength(body) <= 64000, "Webhook payload is too large.");
  if (row.kind === "discord") {
    const url = new URL(target);
    url.searchParams.set("with_components", "true");
    return { target: url.toString(), body, headers };
  }
  return { target, body, headers };
}

export async function sendTestWebhook(
  store: PostgresStore,
  send: typeof safeRequest = safeRequest,
  kind?: WebhookKind,
) {
  if (!kind) {
    const rows = await store.query(
      "SELECT id FROM lux_webhooks WHERE owner=$1 AND kind<>'recipient'",
      [store.owner],
    );
    ensure((rows.rowCount ?? 0) <= 1, "Choose a webhook destination.");
  }
  const row = (
    await store.query(
      `UPDATE lux_webhooks SET last_test_at=now()
       WHERE owner=$1 AND kind<>'recipient' AND ($2::text IS NULL OR kind=$2)
         AND (last_test_at IS NULL OR last_test_at<=now()-interval '1 minute')
       RETURNING *`,
      [store.owner, kind ?? null],
    )
  ).rows[0] as WebhookRow | undefined;
  if (!row) {
    const configured = await store.query(
      "SELECT 1 FROM lux_webhooks WHERE owner=$1 AND kind<>'recipient' AND ($2::text IS NULL OR kind=$2)",
      [store.owner, kind ?? null],
    );
    ensure(configured.rowCount, "Save an outgoing webhook first.", 404);
    throw new UserError("Wait one minute before another test message.", 429);
  }
  const request = webhookRequest(
    row,
    {
      id: randomUUID(),
      type: "webhook.test",
      createdAt: new Date().toISOString(),
    },
    "Lux test notification. New bugs will appear here.",
  );
  const response = await send(request.target, {
    method: "POST",
    body: request.body,
    headers: request.headers,
    allowLocal: localRuntime(),
    signal: AbortSignal.timeout(10000),
    maxBytes: 0,
  });
  ensure(
    response.status >= 200 && response.status < 300,
    `Webhook returned HTTP ${response.status}.`,
    502,
  );
  return { sent: true };
}

// Deliveries d that may be sent when their time comes: none for erased runs or
// people removed from a self-hosted server, and Discord finding alerts only
// after the run ends.
export const sendableDeliveries = `lux_webhook_deliveries d
       JOIN lux_webhooks w ON w.id=d.webhook_id
       AND NOT EXISTS (SELECT 1 FROM lux_run_data_deletions x WHERE x.owner=d.owner AND
         (x.run_id::text=d.event_payload#>>'{run,id}' OR EXISTS
           (SELECT 1 FROM lux_records f WHERE f.owner=d.owner AND f.kind='finding'
            AND (f.id=d.finding_id OR (d.event_type='finding.not_reproduced' AND f.id::text=d.event_payload->>'findingId'))
            AND f.data->>'runId'=x.run_id::text)))
       WHERE NOT ${removedOwner("d.owner")}
       AND (w.kind<>'discord' OR d.finding_id IS NULL OR EXISTS (SELECT 1 FROM lux_records f JOIN lux_records r ON r.owner=f.owner AND r.kind='run' AND r.id=(f.data->>'runId')::uuid WHERE f.owner=d.owner AND f.kind='finding' AND f.id=d.finding_id AND (r.data->>'state' IN ('completed','stopped','failed') OR (r.data->>'state'='blocked' AND r.data ? 'completedAt')))) AND d.attempts<${DELIVERY_ATTEMPTS}`;
const receiver =
  "(CASE WHEN w.kind IN ('email','recipient') THEN 'email' ELSE w.id::text END)";
type ClaimedDelivery = DeliveryRow & { receiver: string };
// Skips the receivers that are getting an alert now.
async function claimDelivery(busy: string[]) {
  const result = await database().query(
    `WITH due AS (
       SELECT d.id,${receiver} AS receiver FROM ${sendableDeliveries} AND NOT ${receiver}=ANY($1::text[]) AND (
         (d.status='pending' AND d.next_attempt_at<=now())
         OR (d.status='sending' AND d.locked_at<now()-interval '2 minutes')
       )
       ORDER BY d.next_attempt_at,d.created_at
       FOR UPDATE OF d SKIP LOCKED LIMIT 1
     )
     UPDATE lux_webhook_deliveries d
     SET status='sending',attempts=attempts+1,locked_at=now(),updated_at=now()
     FROM due WHERE d.id=due.id RETURNING d.*,due.receiver`,
    [busy],
  );
  return result.rows[0] as ClaimedDelivery | undefined;
}

export async function deliverPendingWebhooks(
  limit = 3,
  deadline = Date.now() + 40000,
  send: typeof safeRequest = safeRequest,
) {
  await database().query(
    `UPDATE lux_webhook_deliveries SET status='failed',locked_at=NULL,
       last_error='Delivery stopped after five attempts.',updated_at=now()
     WHERE status='sending' AND attempts>=${DELIVERY_ATTEMPTS} AND locked_at<now()-interval '2 minutes'`,
  );
  let delivered = 0;
  const deliver = async (delivery: ClaimedDelivery) => {
    const store = new PostgresStore(delivery.owner);
    let status: number | undefined, error: string | undefined;
    let finding: Finding | undefined;
    let kind: string | undefined, failure: unknown;
    try {
      const row = (
        await store.query(
          "SELECT * FROM lux_webhooks WHERE id=$1 AND owner=$2",
          [delivery.webhook_id, delivery.owner],
        )
      ).rows[0] as WebhookRow | undefined;
      if (!row) return;
      kind = row.kind;
      if (row.kind === "email" || row.kind === "recipient") {
        const sent = await database().query(
          `SELECT count(*) FILTER (WHERE d.owner=$1)::int AS n,
             count(*) FILTER (WHERE w.kind='recipient')::int AS recipients
           FROM lux_webhook_deliveries d JOIN lux_webhooks w ON w.id=d.webhook_id
           WHERE w.kind IN ('email','recipient') AND d.status='delivered' AND d.delivered_at>now()-interval '1 day'`,
          [row.owner],
        );
        ensure(
          row.kind === "email" ||
            sent.rows[0].recipients < DAILY_RECIPIENT_EMAIL_LIMIT,
          "Lux reached its daily limit for alerts to other people.",
          409,
        );
        ensure(
          sent.rows[0].n < DAILY_EMAIL_LIMIT,
          `Daily email limit reached. Lux sends at most ${DAILY_EMAIL_LIMIT} alert emails a day.`,
          409,
        );
      }
      let event:
        | ReturnType<typeof eventPayload>
        | ReturnType<typeof notReproducedPayload>
        | {
            id: string;
            type: "run.failed" | "schedule.completed" | "cost.threshold";
            createdAt: string;
            summary: string;
            run?: { id: string };
            agent?: { id: string; name: string };
            project?: { id: string; name: string };
            cost?: {
              month: string;
              thresholdCents: number;
              estimatedMicros: number;
            };
          };
      let summary: string;
      let destination: string | undefined;
      const linkDestination = row.kind === "github" ? "github" : "webhook";
      if (delivery.finding_id) {
        finding = await store.get("finding", delivery.finding_id);
        const snoozedUntil = await findingSnoozedUntil(store, finding);
        if (snoozedUntil) {
          await waitDelivery(store, delivery.id, snoozedUntil);
          return;
        }
        ensure(
          ["confirmed", "suspected"].includes(finding.status) ||
            (finding.status === "duplicate" && finding.regressionOf),
          "Finding has no reportable status.",
        );
        const run = await store.get("run", finding.runId);
        if (run.investigation?.private)
          await openPrivateRepository(store, run.snapshot.project.id);
        finding = sharedFinding(finding);
        event = eventPayload(delivery, finding, run);
        event.finding.url = await messageLink(
          linkDestination,
          store,
          process.env.APP_ORIGIN!,
          "finding",
          event.finding.id,
        );
        summary = `${finding.regressionOf ? "Bug returned: " : ""}${finding.title}\n${event.finding.url}`;
      } else if (delivery.event_payload?.findingId) {
        // Not kept in `finding`: that would post it as a new bug in Discord.
        const checked = sharedFinding(
          await store.get("finding", delivery.event_payload.findingId),
        );
        event = notReproducedPayload(
          delivery,
          checked,
          await store.get("run", checked.runId),
        );
        event.finding.url = await messageLink(
          linkDestination,
          store,
          process.env.APP_ORIGIN!,
          "finding",
          event.finding.id,
        );
        summary = `Couldn't confirm this bug: ${checked.title}\n${event.finding.url}`;
      } else {
        ensure(
          delivery.event_type &&
            delivery.event_type !== "finding.not_reproduced" &&
            delivery.event_payload,
          "Notification is invalid.",
        );
        const { agent } = delivery.event_payload;
        const text =
          delivery.event_type === "schedule.completed" && agent
            ? publicScheduleSummary(agent.name, delivery.event_payload.summary)
            : delivery.event_payload.summary;
        event = {
          id: delivery.id,
          type: delivery.event_type,
          createdAt: new Date(delivery.created_at).toISOString(),
          summary: text,
          run: delivery.event_payload.run,
          agent: delivery.event_payload.agent,
          project: delivery.event_payload.project,
          cost: delivery.event_payload.cost,
        };
        const origin = process.env.APP_ORIGIN;
        ensure(origin, "APP_ORIGIN is required.", 503);
        const endpoint = event.run
          ? await messageLink(
              linkDestination,
              store,
              origin,
              "run",
              event.run.id,
            )
          : event.agent
            ? await messageLink(
                linkDestination,
                store,
                origin,
                "agent",
                event.agent.id,
              )
            : origin;
        if (event.run || event.agent) destination = endpoint;
        summary = `${text}\n${endpoint}`;
      }
      if (
        row.kind === "discord" &&
        row.oauth_managed &&
        process.env.DISCORD_BOT_TOKEN &&
        process.env.DISCORD_APPLICATION_ID &&
        row.discord_channel_id &&
        row.discord_guild_id &&
        finding
      ) {
        const run = await store.get("run", finding.runId);
        await deliverDiscordFinding(
          store,
          row.id,
          finding,
          run,
          {
            channelId: row.discord_channel_id,
            guildId: row.discord_guild_id,
            mentionId: row.mention_id,
            deadline,
          },
          send,
        );
        status = 200;
      } else {
        const request = webhookRequest(row, event, summary, destination);
        const response = await send(request.target, {
          method: "POST",
          body: request.body,
          headers: request.headers,
          allowLocal: localRuntime(),
          signal: AbortSignal.timeout(
            Math.max(1, Math.min(10000, deadline - Date.now())),
          ),
          maxBytes: 0,
        });
        status = response.status;
        if (status < 200 || status >= 300)
          error = `Webhook returned HTTP ${status}.`;
      }
    } catch (cause) {
      failure = cause;
      if (cause instanceof UserError) {
        status = cause.status;
        error = cause.message;
      } else error = "Webhook connection failed.";
    }
    const retry =
      !!error &&
      delivery.attempts < DELIVERY_ATTEMPTS &&
      (status === undefined ||
        status === 408 ||
        status === 429 ||
        status >= 500);
    const finalStatus = error ? (retry ? "pending" : "failed") : "delivered";
    const publicStatus = error ? (retry ? "retrying" : "failed") : "delivered";
    // One line when Lux gives up. The receiver often caused it, so it warns.
    if (finalStatus === "failed")
      withLogContext(
        {
          owner: delivery.owner,
          runId: finding?.runId ?? delivery.event_payload?.run?.id,
        },
        () =>
          log.warn("Alert could not be delivered", {
            kind,
            attempts: delivery.attempts,
            reason: error,
            error: failure,
          }),
      );
    await store.transaction(async () => {
      await store.query(
        `UPDATE lux_webhook_deliveries
         SET status=$2,next_attempt_at=now()+($3::int*interval '1 second'),locked_at=NULL,
             response_status=$4,last_error=$5,updated_at=now(),
             delivered_at=CASE WHEN $2='delivered' THEN now() ELSE NULL END
         WHERE id=$1 AND status='sending'`,
        [
          delivery.id,
          finalStatus,
          retry ? deliveryRetrySeconds(delivery.attempts) : 0,
          status || null,
          error || null,
        ],
      );
      await store.query(
        `UPDATE lux_webhooks SET last_delivery_at=now(),last_delivery_status=$2,last_error=$3
         WHERE id=$1`,
        [delivery.webhook_id, publicStatus, error || null],
      );
    });
    if (!error) delivered++;
  };
  // One receiver gets its alerts in order. Emails share daily limits, so they
  // go one at a time too.
  await claimTogether(
    limit,
    async (busy) =>
      Date.now() < deadline - 1000 ? claimDelivery(busy) : undefined,
    deliver,
    { group: (delivery) => delivery.receiver },
  );
  await database().query(
    `DELETE FROM lux_webhook_deliveries WHERE id IN (
       SELECT id FROM lux_webhook_deliveries
       WHERE status IN ('delivered','failed') AND updated_at<now()-interval '30 days'
       LIMIT 100
     )`,
  );
  await database().query(
    `DELETE FROM lux_discord_finding_threads WHERE (webhook_id,finding_id) IN (SELECT t.webhook_id,t.finding_id FROM lux_discord_finding_threads t WHERE t.created_at<now()-interval '30 days' AND NOT EXISTS(SELECT 1 FROM lux_webhook_deliveries d WHERE d.webhook_id=t.webhook_id AND d.finding_id=t.finding_id AND d.status IN ('pending','sending')) LIMIT 100)`,
  );
  return delivered;
}
