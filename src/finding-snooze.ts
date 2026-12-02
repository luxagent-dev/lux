import { randomUUID } from "node:crypto";
import { ensure, type Finding } from "./domain.ts";
import type { PostgresStore } from "./postgres.ts";
import { isFindingSnoozed } from "./finding-snooze-inputs.ts";

// Active + future deadline/open original -> snoozed; snoozed + new future date
// -> rescheduled; snoozed + null/closed queue state -> active/closed. Time passing
// derives Active without a worker. Repeating the same deadline has no effects.
export function snoozeDeadline(
  finding: Finding,
  requested: string | null | undefined,
  open: boolean,
  now = Date.now(),
) {
  if (!open) {
    ensure(!requested, "Reopen this finding before snoozing it.", 409);
    return undefined;
  }
  if (requested === undefined) return finding.snoozedUntil;
  if (requested === null) return undefined;
  ensure(
    !finding.duplicateOf && ["confirmed", "suspected"].includes(finding.status),
    "Snooze the original confirmed finding or issue report.",
    409,
  );
  const deadline = new Date(requested).toISOString();
  if (deadline === finding.snoozedUntil) return deadline;
  ensure(
    Date.parse(deadline) > now && Date.parse(deadline) <= now + 365 * 86400_000,
    "Choose a future time within the next year.",
  );
  return deadline;
}

export async function findingSnoozedUntil(
  store: PostgresStore,
  finding: Finding,
) {
  const original = finding.duplicateOf
    ? await store.get("finding", finding.duplicateOf)
    : finding;
  return isFindingSnoozed(original) ? original.snoozedUntil : undefined;
}

// Future-dated reminders use the existing inbox. Rescheduling replaces the
// reminder atomically; no extra scheduler, polling loop or cloud resource exists.
export async function changeSnooze(
  store: PostgresStore,
  before: Finding,
  after: Finding,
  actor: string,
) {
  if (before.snoozedUntil === after.snoozedUntil) return;
  await store.query(
    "DELETE FROM lux_finding_notifications WHERE owner=$1 AND finding_id=$2 AND kind='snooze_due'",
    [store.owner, after.id],
  );
  if (isFindingSnoozed(after)) {
    await store.query(
      `INSERT INTO lux_finding_notifications(owner,id,recipient_user_id,finding_id,actor_user_id,kind,created_at)
      VALUES($1,$2,$3,$4,$3,'snooze_due',$5)`,
      [store.owner, randomUUID(), actor, after.id, after.snoozedUntil],
    );
  }
  // Existing alerts wait without consuming delivery attempts. New observations
  // of a snoozed original do not queue more alerts. Unsnoozing releases pending.
  await store.query(
    `UPDATE lux_webhook_deliveries d SET next_attempt_at=$3,updated_at=now()
    WHERE d.owner=$1 AND d.status='pending' AND d.finding_id IN (
      SELECT id FROM lux_records WHERE owner=$1 AND kind='finding' AND (id=$2 OR data->>'duplicateOf'=$2::text)
    )`,
    [store.owner, after.id, after.snoozedUntil || new Date().toISOString()],
  );
}
