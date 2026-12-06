import type { PostgresStore } from "./postgres.ts";
import { seal, unseal } from "./secrets.ts";
import { ensure } from "./domain.ts";
export const GOOGLE_RECORD_PREFIX = {
  session: "luxg_",
  vault: "luxgv_",
} as const;
export type GoogleRecord = {
  id: string;
  revision: number;
  kind: "session" | "vault";
  metadata: Record<string, string>;
  [key: string]: unknown;
};
export interface GoogleJournal {
  get(id: string): Promise<GoogleRecord | undefined>;
  save(record: GoogleRecord): Promise<void>;
  list(
    metadata: Record<string, string>,
    kind?: GoogleRecord["kind"],
  ): Promise<GoogleRecord[]>;
}
export function postgresGoogleJournal(store: PostgresStore): GoogleJournal {
  const context = (id: string) => `${store.owner}:google:${id}`;
  const decode = (row: { id: string; value: string }) =>
    JSON.parse(unseal(row.value, context(row.id))) as GoogleRecord;
  return {
    async get(id) {
      const row = (
        await store.query(
          "SELECT id,value FROM lux_google_journal WHERE owner=$1 AND id=$2",
          [store.owner, id],
        )
      ).rows[0];
      return row ? decode(row) : undefined;
    },
    async save(record) {
      const next = { ...record, revision: record.revision + 1 };
      const value = seal(JSON.stringify(next), context(record.id));
      const result =
        record.revision === 0
          ? await store.query(
              "INSERT INTO lux_google_journal(owner,id,value,revision) VALUES($1,$2,$3,1) ON CONFLICT DO NOTHING",
              [store.owner, record.id, value],
            )
          : await store.query(
              "UPDATE lux_google_journal SET value=$3,revision=revision+1 WHERE owner=$1 AND id=$2 AND revision=$4",
              [store.owner, record.id, value, record.revision],
            );
      ensure(
        result.rowCount === 1,
        "Google session changed. Retry the operation.",
        409,
      );
      record.revision = next.revision;
    },
    async list(metadata, kind) {
      const rows = (
        await store.query(
          "SELECT id,value FROM lux_google_journal WHERE owner=$1 AND ($2::text IS NULL OR starts_with(id,$2))",
          [store.owner, kind ? GOOGLE_RECORD_PREFIX[kind] : null],
        )
      ).rows;
      return rows
        .map(decode)
        .filter(
          (r) =>
            (!kind || r.kind === kind) &&
            Object.entries(metadata).every(([k, v]) => r.metadata[k] === v),
        );
    },
  };
}
export function memoryGoogleJournal(): GoogleJournal {
  const records = new Map<string, GoogleRecord>();
  return {
    async get(id) {
      return structuredClone(records.get(id));
    },
    async save(record) {
      ensure(
        (records.get(record.id)?.revision || 0) === record.revision,
        "Google session changed. Retry the operation.",
        409,
      );
      record.revision++;
      records.set(record.id, structuredClone(record));
    },
    async list(metadata, kind) {
      return structuredClone(
        [...records.values()].filter(
          (r) =>
            (!kind || r.kind === kind) &&
            Object.entries(metadata).every(([k, v]) => r.metadata[k] === v),
        ),
      );
    },
  };
}
