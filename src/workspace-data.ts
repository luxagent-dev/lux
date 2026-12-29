import type { PostgresStore } from "./postgres.ts";
import type { Evidence } from "./domain.ts";
import { ensure } from "./domain.ts";
import { dataPrivacyInput } from "./workspace-data-inputs.ts";
import type { DataPrivacy } from "./workspace-data-inputs.ts";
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
const email =
  /[A-Z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Z0-9.-]{1,253}\.[A-Z]{2,63}/gi;
function redactEmailText(value: string): string;
function redactEmailText(value: unknown): unknown;
function redactEmailText(value: unknown): unknown {
  // Base64 attachments and integrity hashes contain no email separator.
  if (typeof value === "string")
    return value.includes("@") ? value.replace(email, "[redacted]") : value;
  if (Array.isArray(value)) return value.map((item) => redactEmailText(item));
  if (value && typeof value === "object") {
    // Reserve original keys even when they occur after a matching address.
    const fields = new Map<string, unknown>();
    let suffix = 2;
    for (const [key, item] of Object.entries(value)) {
      const masked = redactEmailText(key);
      let name = masked;
      while (name !== key && (Object.hasOwn(value, name) || fields.has(name)))
        name = `${masked} ${suffix++}`;
      fields.set(name, redactEmailText(item));
    }
    return Object.fromEntries(fields);
  }
  return value;
}
export { email as evidenceEmailPattern };
export async function retainedEvidence(
  store: Store,
  evidence: Evidence,
  privacy?: DataPrivacy,
): Promise<Evidence> {
  privacy ??= await dataPrivacy(store);
  const copy = privacy.redactEmails
    ? {
        ...evidence,
        ...(evidence.trace && {
          trace: {
            ...evidence.trace,
            name: redactEmailText(evidence.trace.name).slice(0, 200),
            ...(evidence.trace.preview && {
              preview: redactEmailText(evidence.trace.preview).slice(0, 500),
            }),
          },
        }),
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
