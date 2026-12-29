import { createHash } from "node:crypto";
import * as z from "zod";
import {
  ensure,
  secretVariants,
  TRACE_PART,
  TRACE_PIECES,
  traceStepSchema,
} from "./domain.ts";
import type { Evidence, RecordBase } from "./domain.ts";

type Input = Omit<Evidence, keyof RecordBase>;
// JSON can escape each UTF-16 code unit as six ASCII bytes. Leave room
// for the bounded step metadata, including source, preview and session IDs.
export const TRACE_OBJECT_BYTES = TRACE_PART * 6 + 24000;
const fragment = traceStepSchema.pick({
  source: true,
  traceId: true,
  spanId: true,
  parentId: true,
  type: true,
  name: true,
  status: true,
  timing: true,
  attemptId: true,
  fragmentOf: true,
});
const action = z.object({ action: z.string().max(200) }).strict();
const observation = z.object({ body: z.string().max(TRACE_PART) }).strict();
const invalid = "Invalid trace content reference.";

export function checkTraceText(item: Input, status: number) {
  const trace = item.trace;
  ensure(
    item.kind === "trace" &&
      trace &&
      trace.traceId === item.runId.replaceAll("-", "") &&
      action.safeParse(item.action).success &&
      observation.safeParse(item.observation).success &&
      !item.attachmentsOmitted &&
      traceStepSchema.safeParse(trace).success &&
      Boolean(trace.parts) === Boolean(trace.payloadHash) &&
      (!trace.fragmentOf ||
        (trace.type === "evidence" &&
          fragment.safeParse(trace).success &&
          (!trace.parentId || trace.parentId === trace.fragmentOf))),
    invalid,
    status,
  );
}

// Only the server may know the project's login. Keep the indexes of
// substitutions in the sealed write receipt, never the credentials. Include
// literal masks so they survive a round trip alongside real replacements.
export type TraceMasks = { compact: boolean; indexes: number[] };
function replacements(secrets: string[], compact: boolean) {
  return ["[redacted]", ...secretVariants(secrets), ...(compact ? ["*"] : [])];
}

export function traceMasks(
  original: string,
  clean: string,
  secrets: string[],
  compact: boolean,
): TraceMasks | undefined {
  if (original === clean) return undefined;
  const variants = replacements(secrets, compact);
  const indexes: number[] = [];
  let offset = 0;
  for (const match of clean.matchAll(compact ? /\*/g : /\[redacted\]/g)) {
    const index = variants.findIndex((value) =>
      original.startsWith(value, match.index + offset),
    );
    ensure(index >= 0, invalid, 403);
    indexes.push(index);
    offset += variants[index]!.length - match[0].length;
  }
  const masks = { compact, indexes };
  ensure(workerTraceText(clean, masks, secrets) === original, invalid, 403);
  return masks;
}

export function workerTraceText(
  clean: string,
  masks: TraceMasks | undefined,
  secrets: string[],
) {
  if (!masks) return clean;
  const variants = replacements(secrets, masks.compact);
  const pieces = clean.split(masks.compact ? "*" : "[redacted]");
  ensure(pieces.length === masks.indexes.length + 1, invalid, 403);
  let original = pieces[0]!;
  for (const [index, entry] of masks.indexes.entries()) {
    const text = variants[entry];
    ensure(text !== undefined, invalid, 403);
    original += text + pieces[index + 1]!;
    ensure(original.length <= TRACE_PART, invalid, 403);
  }
  return original;
}

// Reserve the worst case for every part before looking up the first one.
// A manifest cannot spend the unused space in one part on a larger sibling.
export function tracePartIds(item: Input, status: number) {
  checkTraceText(item, status);
  const ids = item.trace!.parts!;
  ensure(
    item.observation.body!.length + ids.length * TRACE_PART <=
      TRACE_PART * TRACE_PIECES,
    invalid,
    status,
  );
  return ids.map((id) => id.toLowerCase());
}

export function checkTraceLink(item: Input, part: Evidence, status: number) {
  ensure(
    part.kind === "trace" &&
      part.runId === item.runId &&
      part.trace?.traceId === item.trace!.traceId &&
      part.trace.fragmentOf === item.trace!.spanId &&
      !part.trace.parts,
    invalid,
    status,
  );
}

export function joinTrace(item: Input, parts: Evidence[], status: number) {
  let body = item.observation.body!;
  for (const part of parts) {
    checkTraceLink(item, part, status);
    checkTraceText(part, status);
    body += part.observation.body!;
  }
  ensure(
    createHash("sha256").update(body).digest("hex") === item.trace!.payloadHash,
    "Trace content integrity check failed.",
    status,
  );
  return body;
}
