import * as z from "zod";
import type { Storage } from "./storage.ts";
import { ensure, evidenceSummary } from "./domain.ts";
import type { Evidence } from "./domain.ts";

export const MAX_RECORDING_BYTES = 3_000_000;
export const recordingSchema = z
  .object({
    mediaType: z.enum(["video/mp4", "video/webm"]),
    data: z
      .string()
      .max(4_000_000)
      .regex(/^[A-Za-z0-9+/]*={0,2}$/),
  })
  .strict();
async function linkedFindingEvidence(store: Storage, id: string) {
  const finding = await store.get("finding", id);
  // Only explicitly linked evidence can represent this finding, even when a run
  // reports several different bugs. Retention is enforced by the storage owner.
  const available = (
    await store.forRun("evidence", finding.runId, false)
  ).filter((e) => finding.evidenceIds.includes(e.id));
  return { finding, available: available.slice(0, 50) };
}
export async function findingRecording(store: Storage, id: string) {
  const { finding, available } = await linkedFindingEvidence(store, id);
  const summary = available.find(
    (e) => e.observation.hasRecording || e.observation.recording,
  );
  const evidence = summary
    ? await store.get("evidence", summary.id)
    : undefined;
  return {
    recording: evidence?.observation.recording,
    expired: !available.length && !!finding.evidenceIds.length,
  };
}
export async function findingReproduction(store: Storage, id: string) {
  const { finding, available } = await linkedFindingEvidence(store, id);
  // Each item can read from the evidence bucket, so load a few at a time.
  const evidence: Evidence[] = [];
  for (let offset = 0; offset < available.length; offset += 8)
    evidence.push(
      ...(await Promise.all(
        available
          .slice(offset, offset + 8)
          .map(async (item) => store.get("evidence", item.id)),
      )),
    );
  const recording = evidence.find((e) => e.observation.recording)?.observation
    .recording;
  return {
    recording,
    detail: {
      finding: {
        id: finding.id,
        title: finding.title,
        surface: finding.surface,
        steps: finding.steps,
        actual: finding.actual,
        expected: finding.expected,
        suggestedFix: finding.suggestedFix,
      },
      evidence: evidence.map((item) => ({
        ...evidenceSummary(item),
        observation: {
          ...evidenceSummary(item).observation,
          ...(item.observation.body ? { body: item.observation.body } : {}),
        },
      })),
      recordingUrl: recording ? `/api/findings/${id}/recording` : undefined,
      expired: !available.length && !!finding.evidenceIds.length,
    },
  };
}
export function recordingResponse(raw: unknown, range: string | null) {
  ensure(raw, "No saved recording for this finding.", 404);
  const recording = recordingSchema.parse(raw);
  const bytes = Buffer.from(recording.data, "base64");
  ensure(
    bytes.length > 0 && bytes.length <= MAX_RECORDING_BYTES,
    "Invalid recording.",
    413,
  );
  const headers = {
    "Content-Type": recording.mediaType,
    "Cache-Control": "private, no-store",
    "Accept-Ranges": "bytes",
    "X-Content-Type-Options": "nosniff",
  };
  if (!range)
    return new Response(bytes, {
      headers: { ...headers, "Content-Length": String(bytes.length) },
    });
  const match = /^bytes=(\d*)-(\d*)$/.exec(range);
  const start = match
    ? match[1]
      ? Number(match[1])
      : Math.max(0, bytes.length - Number(match[2]))
    : NaN;
  const end =
    match?.[1] && match[2]
      ? Math.min(bytes.length - 1, Number(match[2]))
      : bytes.length - 1;
  if (
    !match ||
    (!match[1] && !match[2]) ||
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start > end ||
    start >= bytes.length
  )
    return new Response(null, {
      status: 416,
      headers: { ...headers, "Content-Range": `bytes */${bytes.length}` },
    });
  return new Response(bytes.subarray(start, end + 1), {
    status: 206,
    headers: {
      ...headers,
      "Content-Length": String(end - start + 1),
      "Content-Range": `bytes ${start}-${end}/${bytes.length}`,
    },
  });
}
