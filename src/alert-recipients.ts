import { randomBytes, randomUUID } from "node:crypto";
import * as z from "zod";
import { requireAccountNotDeleted } from "./account-status.ts";
import { ensure, UserError } from "./domain.ts";
import { emailAvailable, sendEmail } from "./email.ts";
import { log } from "./operational-logs.ts";
import { PostgresStore, database } from "./postgres.ts";
import { digest, seal } from "./secrets.ts";
import { inbox } from "./workspace-invitation-email.ts";

// Confirmation emails can go to any address, so each limit covers every
// workspace. A workspace owner answers for everyone who adds people there.
const DAILY_LIMITS = { address: 3, owner: 20, total: 100 };
export const RECIPIENT_LIMIT = 10;

export const alertRecipientSchema = z
  .object({
    email: z.string().trim().toLowerCase().email().max(254),
    projectIds: z
      .array(z.uuid())
      .min(1)
      .max(100)
      .optional()
      .describe("Send only these projects' bugs. Omit for every project."),
  })
  .strict();

export type AlertRecipientState =
  | "pending"
  | "expired"
  | "confirmed"
  | "unsubscribed";
type RecipientRow = {
  id: string;
  owner: string;
  email: string;
  project_ids: string[] | null;
  created_at: Date | string;
  expires_at: Date | string;
  confirmed_at: Date | string | null;
  unsubscribed_at: Date | string | null;
};

// Saved times decide the state of a row that was not removed.
//   none/removed/expired/pending --add--> pending (a new link replaces the old)
//   pending/unsubscribed --recipient confirms--> confirmed
//   pending/expired/confirmed --recipient unsubscribes--> unsubscribed
//   pending/expired/confirmed --owner removes--> removed
// Only the recipient can leave unsubscribed. Repeating an event changes nothing.
function recipientState(row: RecipientRow): AlertRecipientState {
  if (row.unsubscribed_at) return "unsubscribed";
  if (row.confirmed_at) return "confirmed";
  return new Date(row.expires_at).getTime() > Date.now()
    ? "pending"
    : "expired";
}

const appLink = (path: string, token: string) => {
  ensure(process.env.APP_ORIGIN, "APP_ORIGIN is required.", 503);
  return `${process.env.APP_ORIGIN.replace(/\/$/, "")}${path}?token=${token}`;
};
export const recipientLink = (token: string) => appLink("/alert-emails", token);
export const recipientUnsubscribeLink = (token: string) =>
  appLink("/api/alert-emails", token);

export async function listAlertRecipients(store: PostgresStore) {
  const rows = (
    await store.query(
      `SELECT r.*,w.last_delivery_at,w.last_delivery_status,w.last_error
       FROM lux_alert_recipients r LEFT JOIN lux_webhooks w ON w.id=r.id AND w.owner=r.owner
       WHERE r.owner=$1 AND r.removed_at IS NULL ORDER BY r.created_at,r.id LIMIT 100`,
      [store.owner],
    )
  ).rows as (RecipientRow & {
    last_delivery_at: Date | null;
    last_delivery_status: string | null;
    last_error: string | null;
  })[];
  const names = await projectNames(
    store,
    rows.flatMap((row) => row.project_ids ?? []),
  );
  return {
    limit: RECIPIENT_LIMIT,
    recipients: rows.map((row) => ({
      id: row.id,
      email: row.email,
      state: recipientState(row),
      ...(row.project_ids
        ? {
            projects: row.project_ids.map((id) => ({
              id,
              name: names.get(id) ?? "Deleted project",
            })),
          }
        : {}),
      createdAt: new Date(row.created_at).toISOString(),
      ...(row.last_delivery_at
        ? { lastDeliveryAt: new Date(row.last_delivery_at).toISOString() }
        : {}),
      ...(row.last_delivery_status
        ? { lastDeliveryStatus: row.last_delivery_status }
        : {}),
      ...(row.last_error ? { lastError: row.last_error } : {}),
    })),
  };
}

async function projectNames(store: PostgresStore, ids: string[]) {
  if (!ids.length) return new Map<string, string>();
  const rows = (
    await store.query(
      "SELECT id::text,data->>'name' AS name FROM lux_records WHERE owner=$1 AND kind='project' AND id=ANY($2::uuid[])",
      [store.owner, ids],
    )
  ).rows as { id: string; name: string }[];
  return new Map(rows.map((row) => [row.id, row.name]));
}

// The names an owner approves. A project they can't read stops the request.
export async function recipientProjects(store: PostgresStore, ids: string[]) {
  const names = await projectNames(store, ids);
  ensure(
    ids.every((id) => names.has(id)),
    "Project not found.",
    404,
  );
  return ids.map((id) => names.get(id)!);
}

async function requireRoom(store: PostgresStore) {
  const count = await store.query(
    `SELECT count(*)::int AS n FROM lux_alert_recipients WHERE owner=$1
       AND removed_at IS NULL AND unsubscribed_at IS NULL
       AND (confirmed_at IS NOT NULL OR expires_at>now())`,
    [store.owner],
  );
  ensure(
    count.rows[0].n < RECIPIENT_LIMIT,
    `Lux can email up to ${RECIPIENT_LIMIT} other people. Remove one first.`,
    409,
  );
}

// Takes one email from the day's allowance. The lock covers the count and the
// new row, so simultaneous requests cannot pass a limit together. Emails that
// fail still count.
async function requireEmailAllowance(
  store: PostgresStore,
  email: string,
  payer: string,
) {
  await store.query(
    "SELECT pg_advisory_xact_lock(hashtextextended('lux-alert-recipient-email',0))",
  );
  const sent = (
    await store.query(
      `SELECT count(*) FILTER (WHERE ${inbox("email")}=${inbox("$1::text")})::int AS address,
         count(*) FILTER (WHERE emailed_for=$2)::int AS owner,
         count(*)::int AS total
       FROM lux_alert_recipients WHERE created_at>now()-interval '1 day'`,
      [email, payer],
    )
  ).rows[0] as { address: number; owner: number; total: number };
  ensure(
    sent.address < DAILY_LIMITS.address,
    "Lux already emailed this address several times today. Try again tomorrow.",
    429,
  );
  if (sent.total >= DAILY_LIMITS.total)
    log.warn("Alert confirmation emails stopped at the daily limit.");
  ensure(
    sent.owner < DAILY_LIMITS.owner && sent.total < DAILY_LIMITS.total,
    "The daily limit for confirmation emails is reached. Try again tomorrow.",
    429,
  );
}

export async function addAlertRecipient(
  store: PostgresStore,
  input: unknown,
  actor: string,
  inviter?: string,
) {
  const { email, ...rest } = alertRecipientSchema.parse(input);
  const projectIds = rest.projectIds && [...new Set(rest.projectIds)];
  ensure(emailAvailable(), "Email is not set up on this Lux instance.", 503);
  const id = randomUUID(),
    token = randomBytes(32).toString("base64url");
  await store.transaction(async () => {
    await requireAccountNotDeleted(store);
    if (projectIds) await recipientProjects(store, projectIds);
    await store.query(
      "DELETE FROM lux_alert_recipients WHERE owner=$1 AND removed_at<now()-interval '30 days'",
      [store.owner],
    );
    // Aliases share an inbox, so unsubscribing one covers them all.
    const existing = (
      await store.query(
        `SELECT * FROM lux_alert_recipients WHERE owner=$1 AND removed_at IS NULL
           AND ${inbox("email")}=${inbox("$2::text")} FOR UPDATE`,
        [store.owner, email],
      )
    ).rows as RecipientRow[];
    const states = existing.map(recipientState);
    ensure(
      !states.includes("unsubscribed"),
      "This person unsubscribed. They can subscribe again from the link in their last email from Lux.",
      409,
    );
    ensure(
      !states.includes("confirmed"),
      "This address already gets alerts.",
      409,
    );
    await store.query(
      "UPDATE lux_alert_recipients SET removed_at=now() WHERE owner=$1 AND id=ANY($2::uuid[])",
      [store.owner, existing.map((row) => row.id)],
    );
    await requireRoom(store);
    const payer = String(
      (
        await store.query(
          "SELECT owner_actor FROM lux_workspaces WHERE owner=$1",
          [store.owner],
        )
      ).rows[0]?.owner_actor ?? store.owner,
    );
    await requireEmailAllowance(store, email, payer);
    await store.query(
      `INSERT INTO lux_alert_recipients(id,owner,email,token_hash,created_by,emailed_for,expires_at,project_ids)
       VALUES($1,$2,$3,$4,$5,$6,now()+interval '7 days',$7)`,
      [id, store.owner, email, digest(token), actor, payer, projectIds ?? null],
    );
    store.noteAuditResource("alert-recipient", id, "create");
  });
  // Send only after the row is saved, so the link always works. The workspace
  // name stays out: its owner could use it to send strangers any message.
  try {
    await sendEmail({
      to: email,
      subject: "Confirm bug alerts from Lux",
      text: [
        `${inviter || "A Lux user"} wants to email you when Lux finds a bug in their software.`,
        `Confirm or decline: ${recipientLink(token)}`,
        "This link works for 7 days. If you don't confirm, you won't get any alerts.",
      ].join("\n\n"),
      idempotencyKey: `alert-recipient/${id}`,
    });
  } catch (error) {
    log.error("Alert confirmation email was not sent.", error);
    await store.query(
      "UPDATE lux_alert_recipients SET removed_at=now() WHERE owner=$1 AND id=$2 AND confirmed_at IS NULL",
      [store.owner, id],
    );
    throw new UserError(
      "Lux could not send the confirmation email. Check the address and try again.",
      502,
    );
  }
  return { id, email, state: "pending" as const };
}

export async function removeAlertRecipient(store: PostgresStore, id: string) {
  return store.transaction(async () => {
    const row = (
      await store.query(
        "SELECT * FROM lux_alert_recipients WHERE owner=$1 AND id=$2 AND removed_at IS NULL FOR UPDATE",
        [store.owner, id],
      )
    ).rows[0] as RecipientRow | undefined;
    ensure(row, "Recipient not found.", 404);
    ensure(
      recipientState(row) !== "unsubscribed",
      "This person already unsubscribed and gets no alerts.",
      409,
    );
    await store.query(
      "UPDATE lux_alert_recipients SET removed_at=now() WHERE owner=$1 AND id=$2",
      [store.owner, id],
    );
    await stopDeliveries(store, id);
    store.noteAuditResource("alert-recipient", id, "delete");
    return { removed: true };
  });
}

// Takes these addresses off the alert emails, unless a current member has one.
// Someone who unsubscribed stays on record, so they can't be added again without
// their own choice.
export async function removeRecipientAddresses(
  store: PostgresStore,
  addresses: string[],
) {
  const removed = await store.query(
    `UPDATE lux_alert_recipients SET removed_at=now()
     WHERE owner=$1 AND lower(email)=ANY($2::text[])
       AND removed_at IS NULL AND unsubscribed_at IS NULL
       AND NOT EXISTS(SELECT 1 FROM lux_finding_team_members m
         WHERE m.owner=$1 AND lower(m.email)=lower(lux_alert_recipients.email))
     RETURNING id`,
    [store.owner, addresses.map((address) => address.toLowerCase())],
  );
  for (const { id } of removed.rows) {
    await stopDeliveries(store, id);
    store.noteAuditResource("alert-recipient", id, "delete");
  }
}

// For a queue that closes. This includes people who unsubscribed, because their
// link could start the alerts again.
export async function removeAllRecipients(store: PostgresStore) {
  const removed = await store.query(
    "UPDATE lux_alert_recipients SET removed_at=now() WHERE owner=$1 AND removed_at IS NULL RETURNING id",
    [store.owner],
  );
  for (const { id } of removed.rows) {
    await stopDeliveries(store, id);
    store.noteAuditResource("alert-recipient", id, "delete");
  }
}

// Deleting the destination also deletes its queued alerts.
const stopDeliveries = (store: PostgresStore, id: string) =>
  store.query(
    "DELETE FROM lux_webhooks WHERE owner=$1 AND id=$2 AND kind='recipient'",
    [store.owner, id],
  );

const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
async function rowForToken(token: string) {
  if (!tokenPattern.test(token)) return undefined;
  return (
    await database().query(
      "SELECT * FROM lux_alert_recipients WHERE token_hash=$1 AND removed_at IS NULL",
      [digest(token)],
    )
  ).rows[0] as RecipientRow | undefined;
}

// What the person holding an emailed link may see. Reading never changes
// anything, because mail scanners open links.
export async function readRecipientLink(token: string) {
  const row = await rowForToken(token);
  return row ? { email: row.email, state: recipientState(row) } : undefined;
}

// The recipient's own choice. Their link is the proof that they own the inbox.
export async function changeRecipientLink(
  token: string,
  action: "confirm" | "unsubscribe",
) {
  const found = await rowForToken(token);
  ensure(found, "This link no longer works.", 404);
  const store = new PostgresStore(found.owner);
  return store.transaction(async () => {
    await requireAccountNotDeleted(store);
    const row = (
      await store.query(
        "SELECT * FROM lux_alert_recipients WHERE owner=$1 AND id=$2 AND removed_at IS NULL FOR UPDATE",
        [store.owner, found.id],
      )
    ).rows[0] as RecipientRow | undefined;
    ensure(row, "This link no longer works.", 404);
    const state = recipientState(row);
    if (action === "unsubscribe") {
      if (state === "unsubscribed") return state;
      await store.query(
        "UPDATE lux_alert_recipients SET unsubscribed_at=now(),confirmed_at=NULL WHERE owner=$1 AND id=$2",
        [store.owner, row.id],
      );
      await stopDeliveries(store, row.id);
      return "unsubscribed" as const;
    }
    if (state === "confirmed") return state;
    ensure(
      state !== "expired",
      "This link expired. Ask the person who added you to send a new one.",
      410,
    );
    if (state === "unsubscribed") await requireRoom(store);
    await store.query(
      "UPDATE lux_alert_recipients SET confirmed_at=now(),unsubscribed_at=NULL WHERE owner=$1 AND id=$2",
      [store.owner, row.id],
    );
    await store.query(
      "INSERT INTO lux_webhooks(id,owner,kind,target_box,secret_box) VALUES($1,$2,'recipient',$3,$4)",
      [
        row.id,
        store.owner,
        seal(`mailto:${row.email}`, `${store.owner}:webhook:${row.id}:target`),
        seal(token, `${store.owner}:webhook:${row.id}:secret`),
      ],
    );
    return "confirmed" as const;
  });
}
