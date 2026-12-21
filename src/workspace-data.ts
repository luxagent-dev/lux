import type { PostgresStore } from "./postgres.ts";
import type { Evidence } from "./domain.ts";
import { ensure } from "./domain.ts";
import {
  dataPrivacyInput,
  workspaceDataInput,
} from "./workspace-data-inputs.ts";
import type { DataPrivacy } from "./workspace-data-inputs.ts";
import { evidenceRetention } from "./evidence-retention.ts";
type Store = Pick<PostgresStore, "owner" | "query">;
export async function dataPrivacy(store: Store): Promise<DataPrivacy> {
  if (!store.owner.startsWith("workspace:")) return dataPrivacyInput.parse({});
  const row = (
    await store.query(
      "SELECT settings FROM lux_workspace_data_controls WHERE owner=$1",
      [store.owner],
    )
  ).rows[0];
  return dataPrivacyInput.parse(row?.settings || {});
}
export async function workspaceData(store: PostgresStore) {
  const privacy = await dataPrivacy(store);
  return workspaceDataInput.parse({
    ...privacy,
    evidenceDays: (await evidenceRetention(store)).days,
  });
}
const email =
  /[A-Z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Z0-9.-]{1,253}\.[A-Z]{2,63}/gi;
function redactEmailText(value: unknown, key = ""): unknown {
  // Binary bytes and their integrity metadata must remain byte-for-byte intact.
  if (["data", "sha256", "mediaType"].includes(key)) return value;
  if (typeof value === "string") return value.replace(email, "[redacted]");
  if (Array.isArray(value)) return value.map((item) => redactEmailText(item));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        redactEmailText(item, key),
      ]),
    );
  return value;
}
export async function retainedEvidence(
  store: Store,
  evidence: Evidence,
  privacy?: DataPrivacy,
): Promise<Evidence> {
  privacy ??= await dataPrivacy(store);
  const copy = privacy.redactEmails
    ? {
        ...evidence,
        action: redactEmailText(evidence.action) as Evidence["action"],
        observation: redactEmailText(
          evidence.observation,
        ) as Evidence["observation"],
      }
    : { ...evidence, observation: { ...evidence.observation } };
  const omitted = new Set(evidence.attachmentsOmitted || []);
  for (const [field, keep] of [
    ["screenshot", privacy.retainScreenshots],
    ["recording", privacy.retainRecordings],
    ["file", privacy.retainGeneratedFiles],
  ] as const) {
    if (!keep && copy.observation[field]) {
      delete copy.observation[field];
      omitted.add(field);
    }
  }
  if (omitted.size) copy.attachmentsOmitted = [...omitted];
  return copy;
}
export async function requireRunNotDeleting(store: Store, runId: string) {
  if (!store.owner.startsWith("workspace:")) return;
  ensure(
    !(
      await store.query(
        "SELECT 1 FROM lux_run_data_deletions WHERE owner=$1 AND run_id=$2",
        [store.owner, runId],
      )
    ).rowCount,
    "Run data deletion was requested. This run cannot start more work.",
    409,
  );
}
export async function requireRunDataWritable(store: Store, runId: string) {
  if (!store.owner.startsWith("workspace:")) return;
  const row = (
    await store.query(
      "SELECT state,deletion_started_at FROM lux_run_data_deletions WHERE owner=$1 AND run_id=$2",
      [store.owner, runId],
    )
  ).rows[0];
  ensure(
    !row || (row.state === "stopping" && !row.deletion_started_at),
    "Run data is being deleted.",
    410,
  );
}
