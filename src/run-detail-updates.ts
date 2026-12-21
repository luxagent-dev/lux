// A run page reads the whole run once. While the run is live it then asks only
// for activity and evidence saved since the newest record it holds. Those
// records never change after they are saved, so the page appends them. The
// update carries a digest of every record ID in the full run; when the page's
// merged copy does not match it (a record expired, was deleted, or was saved
// out of order), the page reads the whole run again.

type RunRecord = { id: string; createdAt: string };
type RunRecords<T extends RunRecord> = { events: T[]; evidence: T[] };
export type RunDetailUpdate = { after?: string; recordsDigest?: string };

export async function runRecordsDigest(
  events: { id: string }[],
  evidence: { id: string }[],
) {
  const text = [events, evidence]
    .map((records) =>
      records
        .map((record) => record.id)
        .sort()
        .join(","),
    )
    .join("|");
  const hash = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return [...new Uint8Array(hash)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

// The time of the newest activity or evidence record the page holds.
export function newestRunRecord(detail: RunRecords<RunRecord>) {
  let newest: string | undefined;
  for (const record of [...detail.events, ...detail.evidence])
    if (!newest || record.createdAt > newest) newest = record.createdAt;
  return newest;
}

// Keeps records saved at or after `after`. A record saved in the same
// millisecond is sent again rather than missed; the page replaces it by ID.
export async function runDetailSince<
  T extends RunRecords<RunRecord> & RunDetailUpdate,
>(detail: T, after: string | undefined): Promise<T> {
  if (!after) return detail;
  return {
    ...detail,
    events: detail.events.filter((record) => record.createdAt >= after),
    evidence: detail.evidence.filter((record) => record.createdAt >= after),
    after,
    recordsDigest: await runRecordsDigest(detail.events, detail.evidence),
  };
}

function append<T extends RunRecord>(current: T[], added: T[]) {
  const ids = new Set(added.map((record) => record.id));
  return [...current.filter((record) => !ids.has(record.id)), ...added];
}

// Applies an update to the detail the page holds. Returns undefined when the
// merged records no longer match the run, so the caller reads it in full.
export async function mergeRunDetail<
  T extends RunRecords<RunRecord> & RunDetailUpdate,
>(current: T, update: T): Promise<T | undefined> {
  const { after, recordsDigest, ...rest } = update;
  if (!after || !recordsDigest) return update;
  const events = append(current.events, update.events).sort(
    (a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt),
  );
  const evidence = append(current.evidence, update.evidence);
  if ((await runRecordsDigest(events, evidence)) !== recordsDigest) return;
  // oxlint-disable-next-line typescript/consistent-type-assertions -- TypeScript cannot relate a rest spread of a generic detail to T.
  return { ...rest, events, evidence } as T;
}
