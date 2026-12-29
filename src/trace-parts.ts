import { createHash } from "node:crypto";
import * as z from "zod";
import { ensure, TRACE_PART, TRACE_PIECES, traceStepSchema } from "./domain.ts";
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
