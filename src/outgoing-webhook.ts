import { createHmac, randomUUID } from "node:crypto";
import { z } from "zod";
import { ensure, UserError } from "./domain.ts";
import type { Finding, Run } from "./domain.ts";
import { safeRequest } from "./network.ts";
import { PostgresStore, database } from "./postgres.ts";
import { localRuntime } from "./runtime.ts";
import { seal, unseal } from "./secrets.ts";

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
]);
export type WebhookKind = z.infer<typeof webhookInputSchema>["kind"];

type WebhookRow = {
  id: string;
  owner: string;
  kind: WebhookKind;
  target_box: string;
  secret_box: string | null;
};
type DeliveryRow = {
  id: string;
  owner: string;
  webhook_id: string;
  finding_id: string;
  attempts: number;
  created_at: Date | string;
};
export type WebhookStatus = {
  configured: boolean;
  kind?: WebhookKind;
  target?: string;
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
            /^127\./.test(url.hostname))),
      "Webhook URLs must use HTTPS.",
    );
  return url.toString();
}

function webhookValues(input: unknown) {
  const value = webhookInputSchema.parse(input);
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
  if (kind === "github")
    return decodeURIComponent(
      url.pathname.replace(/^\/repos\//, "").replace(/\/dispatches$/, ""),
    );
  return url.host;
}

export async function webhookStatus(
  store: PostgresStore,
): Promise<WebhookStatus> {
  const row = (
    await store.query("SELECT * FROM lux_webhooks WHERE owner=$1", [
      store.owner,
    ])
  ).rows[0] as
    | (WebhookRow & {
        updated_at: Date | string;
        last_delivery_at: Date | string | null;
        last_delivery_status: WebhookStatus["lastDeliveryStatus"] | null;
        last_error: string | null;
      })
    | undefined;
  if (!row) return { configured: false };
  return {
    configured: true,
    kind: row.kind,
    target: displayTarget(
      row.kind,
      unseal(row.target_box, context(row, "target")),
    ),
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

export async function saveWebhook(store: PostgresStore, input: unknown) {
  const value = webhookValues(input),
    id = randomUUID();
  return store.transaction(async () => {
    await store.query("DELETE FROM lux_webhook_deliveries WHERE owner=$1", [
      store.owner,
    ]);
    await store.query("DELETE FROM lux_webhooks WHERE owner=$1", [store.owner]);
    await store.query(
      "INSERT INTO lux_webhooks(id,owner,kind,target_box,secret_box) VALUES($1,$2,$3,$4,$5)",
      [
        id,
        store.owner,
        value.kind,
        seal(value.target, `${store.owner}:webhook:${id}:target`),
        value.secret
          ? seal(value.secret, `${store.owner}:webhook:${id}:secret`)
          : null,
      ],
    );
    return webhookStatus(store);
  });
}

export async function deleteWebhook(store: PostgresStore) {
  return store.transaction(async () => {
    await store.query("DELETE FROM lux_webhook_deliveries WHERE owner=$1", [
      store.owner,
    ]);
    const changed = await store.query(
      "DELETE FROM lux_webhooks WHERE owner=$1 RETURNING id",
      [store.owner],
    );
    ensure(changed.rowCount, "Outgoing webhook not found.", 404);
    return { deleted: true };
  });
}

export async function queueConfirmedFinding(
  store: PostgresStore,
  finding: Pick<Finding, "id" | "status"> &
    Pick<Partial<Finding>, "regressionOf">,
) {
  if (finding.status !== "confirmed" && !finding.regressionOf) return;
  await store.query(
    `INSERT INTO lux_webhook_deliveries(id,owner,webhook_id,finding_id)
     SELECT $2,$1,id,$3 FROM lux_webhooks WHERE owner=$1
     ON CONFLICT(webhook_id,finding_id) DO NOTHING`,
    [store.owner, randomUUID(), finding.id],
  );
}

function eventPayload(delivery: DeliveryRow, finding: Finding, run: Run) {
  const origin = process.env.APP_ORIGIN;
  ensure(origin, "APP_ORIGIN is required.", 503);
  return {
    id: delivery.id,
    type: finding.regressionOf ? "finding.reopened" : "finding.confirmed",
    createdAt: new Date(delivery.created_at).toISOString(),
    finding: {
      id: finding.duplicateOf || finding.id,
      occurrenceId: finding.id,
      url: `${origin.replace(/\/$/, "")}/#finding/${finding.duplicateOf || finding.id}`,
      title: finding.title,
      severity: finding.severity,
      surface: finding.surface,
      expected: finding.expected,
      basis: finding.basis,
      actual: finding.actual,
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

function webhookRequest(
  row: WebhookRow,
  delivery: DeliveryRow,
  finding: Finding,
  run: Run,
) {
  const target = unseal(row.target_box, context(row, "target"));
  const secret = row.secret_box
    ? unseal(row.secret_box, context(row, "secret"))
    : undefined;
  const event = eventPayload(delivery, finding, run);
  const summary = `${finding.regressionOf ? "Bug returned: " : ""}${finding.title}\n${event.finding.url}`;
  let body: string;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "user-agent": "Lux-Webhooks/1",
  };
  if (row.kind === "github") {
    ensure(secret, "GitHub token is unavailable.");
    body = JSON.stringify({
      event_type: finding.regressionOf
        ? "lux_finding_reopened"
        : "lux_finding_confirmed",
      client_payload: event,
    });
    headers.accept = "application/vnd.github+json";
    headers.authorization = `Bearer ${secret}`;
    headers["x-github-api-version"] = "2022-11-28";
  } else if (row.kind === "slack")
    body = JSON.stringify({ text: clip(summary, 3900) });
  else if (row.kind === "discord")
    body = JSON.stringify({
      content: clip(summary, 1900),
      allowed_mentions: { parse: [] },
    });
  else {
    ensure(secret, "Signing secret is unavailable.");
    body = JSON.stringify(event);
    const timestamp = Math.floor(Date.now() / 1000).toString();
    headers["x-lux-event"] = event.type;
    headers["x-lux-delivery"] = delivery.id;
    headers["x-lux-timestamp"] = timestamp;
    headers["x-lux-signature"] = `sha256=${createHmac("sha256", secret)
      .update(`${timestamp}.${body}`)
      .digest("hex")}`;
  }
  ensure(Buffer.byteLength(body) <= 64000, "Webhook payload is too large.");
  return { target, body, headers };
}

async function claimDelivery() {
  const result = await database().query(
    `WITH due AS (
       SELECT d.id FROM lux_webhook_deliveries d
       JOIN lux_webhooks w ON w.id=d.webhook_id
       WHERE d.attempts<5 AND (
         (d.status='pending' AND d.next_attempt_at<=now())
         OR (d.status='sending' AND d.locked_at<now()-interval '2 minutes')
       )
       ORDER BY d.next_attempt_at,d.created_at
       FOR UPDATE OF d SKIP LOCKED LIMIT 1
     )
     UPDATE lux_webhook_deliveries d
     SET status='sending',attempts=attempts+1,locked_at=now(),updated_at=now()
     FROM due WHERE d.id=due.id RETURNING d.*`,
  );
  return result.rows[0] as DeliveryRow | undefined;
}

const retrySeconds = [60, 300, 1800, 7200, 21600];

export async function deliverPendingWebhooks(
  limit = 3,
  deadline = Date.now() + 40000,
  send: typeof safeRequest = safeRequest,
) {
  await database().query(
    `UPDATE lux_webhook_deliveries SET status='failed',locked_at=NULL,
       last_error='Delivery stopped after five attempts.',updated_at=now()
     WHERE status='sending' AND attempts>=5 AND locked_at<now()-interval '2 minutes'`,
  );
  let delivered = 0;
  for (let index = 0; index < limit && Date.now() < deadline - 1000; index++) {
    const delivery = await claimDelivery();
    if (!delivery) break;
    const store = new PostgresStore(delivery.owner);
    let status: number | undefined, error: string | undefined;
    try {
      const row = (
        await store.query(
          "SELECT * FROM lux_webhooks WHERE id=$1 AND owner=$2",
          [delivery.webhook_id, delivery.owner],
        )
      ).rows[0] as WebhookRow | undefined;
      if (!row) continue;
      const finding = await store.get("finding", delivery.finding_id);
      ensure(
        finding.status === "confirmed" ||
          (finding.status === "duplicate" && finding.regressionOf),
        "Finding is not confirmed.",
      );
      const run = await store.get("run", finding.runId);
      const request = webhookRequest(row, delivery, finding, run);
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
    } catch (cause) {
      if (cause instanceof UserError) {
        status = cause.status;
        error = cause.message;
      } else error = "Webhook connection failed.";
    }
    const retry =
      !!error &&
      delivery.attempts < 5 &&
      (status === undefined ||
        status === 408 ||
        status === 429 ||
        status >= 500);
    const finalStatus = error ? (retry ? "pending" : "failed") : "delivered";
    const publicStatus = error ? (retry ? "retrying" : "failed") : "delivered";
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
          retry ? retrySeconds[delivery.attempts - 1] : 0,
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
  }
  await database().query(
    `DELETE FROM lux_webhook_deliveries WHERE id IN (
       SELECT id FROM lux_webhook_deliveries
       WHERE status IN ('delivered','failed') AND updated_at<now()-interval '30 days'
       LIMIT 100
     )`,
  );
  return delivered;
}
