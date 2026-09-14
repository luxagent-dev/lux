import { z } from "zod";
import { ensure, redact } from "./domain.ts";
import type { Evidence, Finding, Observation } from "./domain.ts";
import type { Storage } from "./storage.ts";

export const screenshotSchema = z
  .object({
    mediaType: z.literal("image/jpeg"),
    data: z
      .string()
      .max(160000)
      .regex(/^\/9j\/[A-Za-z0-9+/]*={0,2}$/),
  })
  .strict();
export const attachmentSelectionSchema = z
  .object({
    attachments: z
      .array(
        z
          .object({
            evidenceId: z.string().uuid(),
            kind: z.enum(["screenshot", "network"]),
          })
          .strict(),
      )
      .max(10)
      .refine(
        (items) =>
          new Set(items.map((item) => `${item.kind}:${item.evidenceId}`))
            .size === items.length,
        "Select each attachment once.",
      ),
  })
  .strict();
export type AttachmentSelection = z.infer<
  typeof attachmentSelectionSchema
>["attachments"];

function reportUrl(value: unknown): string {
  if (typeof value !== "string") return "";
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol)) return "";
    return redact(url.origin + url.pathname);
  } catch {
    return "";
  }
}
export async function reportAttachments(
  store: Storage,
  finding: Finding,
  selected: AttachmentSelection,
) {
  const attachments = [];
  for (const item of selected) {
    const evidence = await store.get("evidence", item.evidenceId);
    ensure(
      evidence.runId === finding.runId,
      "Attachment is outside this finding's run.",
      404,
    );
    if (item.kind === "screenshot") {
      ensure(
        evidence.kind === "browser" && evidence.observation.screenshot,
        "This evidence has no screenshot.",
      );
      attachments.push({
        kind: "screenshot" as const,
        evidenceId: evidence.id,
        capturedAt: evidence.createdAt,
        ...screenshotSchema.parse(evidence.observation.screenshot),
      });
    } else {
      ensure(
        ["http", "browser_network"].includes(evidence.kind),
        "Select an HTTP or browser network record.",
      );
      attachments.push({
        kind: "network" as const,
        evidenceId: evidence.id,
        capturedAt: evidence.createdAt,
        method: /^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/.test(
          String(evidence.action.method),
        )
          ? String(evidence.action.method)
          : "",
        url: reportUrl(evidence.observation.url),
        status: evidence.observation.status,
      });
    }
  }
  return attachments;
}
export async function saveAttachments(
  store: Storage,
  findingId: string,
  input: unknown,
) {
  const { attachments } = attachmentSelectionSchema.parse(input);
  return store.transaction(async () => {
    const finding = await store.get("finding", findingId);
    await reportAttachments(store, finding, attachments);
    return store.update("finding", findingId, {
      reportAttachments: attachments,
    });
  });
}
export async function findingReport(store: Storage, findingId: string) {
  const finding = await store.get("finding", findingId);
  return {
    version: 1,
    finding: redact({
      title: finding.title,
      severity: finding.severity,
      status: finding.status,
      surface: reportUrl(finding.surface) || redact(finding.surface),
      expected: finding.expected,
      basis: finding.basis,
      actual: finding.actual,
      steps: finding.steps,
      verification: finding.verification,
    }),
    attachments: await reportAttachments(
      store,
      finding,
      finding.reportAttachments ?? [],
    ),
  };
}
export function evidenceScreenshot(evidence: Evidence): Buffer {
  return Buffer.from(
    screenshotSchema.parse(evidence.observation.screenshot).data,
    "base64",
  );
}

// Call only for Lux records, not target response objects. These fields identify
// records or control execution; they are not text returned by the target.
export function redactRecord<T extends object>(
  record: T,
  secrets: string[] = [],
): T {
  const clean = redact(record, secrets);
  for (const key of [
    "id",
    "runId",
    "projectId",
    "agentId",
    "contextId",
    "candidateId",
    "evidenceIds",
    "duplicateOf",
    "fingerprint",
    "createdAt",
    "updatedAt",
    "kind",
    "phase",
    "state",
    "status",
    "severity",
    "method",
    "key",
    "identity",
    "sessionId",
    "explorerSessionId",
    "verifierSessionIds",
    "ignoredTurnId",
    "sessionAttempt",
    "fixContext",
    "fixEvidenceId",
    "fixResult",
  ]) {
    if (Object.hasOwn(record, key))
      (clean as Record<string, unknown>)[key] = (
        record as Record<string, unknown>
      )[key];
  }
  if (
    "assertion" in record &&
    record.assertion &&
    typeof record.assertion === "object"
  ) {
    const assertion = record.assertion as Record<string, unknown>;
    (clean as Record<string, unknown>).assertion = {
      ...redact(assertion, secrets),
      field: assertion.field,
      operator: assertion.operator,
    };
  }
  if (
    "action" in record &&
    record.action &&
    typeof record.action === "object"
  ) {
    const action = record.action as Record<string, unknown>;
    const safe = redact(action, secrets);
    for (const key of [
      "method",
      "action",
      "identity",
      "selector",
      "key",
      "connection",
      "tool",
    ])
      if (Object.hasOwn(action, key)) safe[key] = action[key];
    if (typeof action.body === "string") {
      try {
        const parsed = JSON.parse(action.body);
        const redacted = JSON.stringify(redact(parsed, secrets));
        safe.body =
          redacted === JSON.stringify(parsed) ? action.body : redacted;
      } catch {
        /* Non-JSON bodies retain the text redaction above. */
      }
    }
    (clean as Record<string, unknown>).action = safe;
  }
  return clean;
}

export function redactToolResult(result: unknown, secrets: string[]) {
  if (
    !result ||
    typeof result !== "object" ||
    !("success" in result) ||
    result.success !== true
  )
    return redact(result, secrets);
  if (!("output" in result) || typeof result.output !== "string")
    return redact(result, secrets);
  let output: unknown;
  try {
    output = JSON.parse(result.output);
  } catch {
    return redact(result, secrets);
  }
  const records = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(records);
    if (!value || typeof value !== "object") return redact(value, secrets);
    const clean =
      "observation" in value
        ? redactEvidence(value as { observation: Observation }, secrets)
        : redactRecord(value, secrets);
    // inspect_run returns records in these three containers.
    for (const key of ["candidate", "coverage", "evidence"])
      if (Object.hasOwn(value, key))
        (clean as Record<string, unknown>)[key] = records(
          (value as Record<string, unknown>)[key],
        );
    return clean;
  };
  return { success: true, output: JSON.stringify(records(output)) };
}

// Redact text, but preserve validated image bytes. Text replacement corrupts JPEG data.
export function redactEvidence<T extends { observation: Observation }>(
  evidence: T,
  secrets: string[] = [],
): T {
  const { screenshot, ...observation } = evidence.observation;
  const clean = redactRecord({ ...evidence, observation }, secrets);
  if (screenshot !== undefined)
    clean.observation.screenshot = screenshotSchema.parse(screenshot);
  return clean;
}
