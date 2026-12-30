import { recordingSchema } from "./finding-reproduction.ts";
import { MAX_SCREENSHOT_BYTES } from "./screenshot-budget.ts";
import { findingVerificationLabel } from "./finding-reading.ts";
import { findingResolutions } from "./fix-check.ts";
import * as z from "zod";
import { compactBrowserEvidence } from "./browser-observation.ts";
import {
  ensure,
  redact,
  redactor,
  activityDetailsSchema,
  traceStepSchema,
  evidenceText,
} from "./domain.ts";
import type { Evidence, Finding, Observation, Redact } from "./domain.ts";
import type { Storage } from "./storage.ts";

export const screenshotSchema = z
  .object({
    mediaType: z.enum(["image/jpeg", "image/png"]),
    data: z
      .string()
      .max(Math.ceil((MAX_SCREENSHOT_BYTES * 4) / 3) + 4)
      .regex(/^(?:\/9j\/|iVBORw0KGgo)[A-Za-z0-9+/]*={0,2}$/),
  })
  .strict()
  .refine(
    (image) =>
      image.mediaType === "image/png"
        ? image.data.startsWith("iVBORw0KGgo")
        : image.data.startsWith("/9j/"),
    "Image format does not match its media type.",
  );
export const toolImageIdsSchema = z.array(z.string().uuid()).max(5);

export function modelToolResult(
  output: unknown,
  browser?: import("./browser-observation.ts").BrowserObservationPresenter,
) {
  const imageEvidenceIds: string[] = [];
  const presented =
    output &&
    typeof output === "object" &&
    "kind" in output &&
    output.kind === "browser" &&
    "observation" in output
      ? browser
        ? browser.present(output as Evidence)
        : compactBrowserEvidence(output as Evidence)
      : output;
  const text = JSON.stringify(presented, (_key, value) => {
    if (value?.observation?.screenshot || value?.observation?.recording) {
      if (value.observation.screenshot)
        screenshotSchema.parse(value.observation.screenshot);
      if (value.observation.screenshot && imageEvidenceIds.length < 5)
        imageEvidenceIds.push(z.string().uuid().parse(value.id));
      return evidenceText(value);
    }
    return value;
  });
  return {
    success: true as const,
    output: text,
    ...(imageEvidenceIds.length ? { imageEvidenceIds } : {}),
  };
}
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

function reportUrl(value: unknown, clean: Redact = redact): string {
  if (typeof value !== "string") return "";
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol)) return "";
    return clean(url.origin + url.pathname);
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
  const records: Promise<Evidence>[] = [];
  for (const [index, item] of selected.entries()) {
    // Each record can hold a picture, so download a few at a time.
    if (index % 8 === 0)
      for (const { evidenceId } of selected.slice(index, index + 8)) {
        const record = (async () => store.get("evidence", evidenceId))();
        // The first problem in the list is the one reported, below.
        record.catch(() => {});
        records.push(record);
      }
    const evidence = await records[index]!;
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
  // A saved record never changes, so the workspace is not held for the downloads.
  await reportAttachments(
    store,
    await store.get("finding", findingId),
    attachments,
  );
  return store.transaction(async () =>
    store.update("finding", findingId, { reportAttachments: attachments }),
  );
}
export async function findingReport(store: Storage, findingId: string) {
  const raw = await store.get("finding", findingId);
  const history = await store.findingHistory(raw.projectId, [
    raw.duplicateOf || raw.id,
  ]);
  const finding =
    findingResolutions(history.findings, history.runs).find(
      (f) => f.id === raw.id,
    ) || raw;
  const selected = finding.reportAttachments ?? [];
  const available = new Set(
    selected.length
      ? (
          await store.forRun("evidence", finding.runId, false, {
            ids: selected.map((item) => item.evidenceId),
          })
        ).map((e) => e.id)
      : [],
  );
  return {
    version: 1,
    finding: findingReportFields(finding),
    attachments: await reportAttachments(
      store,
      finding,
      selected.filter((item) => available.has(item.evidenceId)),
    ),
  };
}
export function findingReportFields(finding: Finding, clean = redactor()) {
  return clean({
    id: finding.id,
    originalFindingId: finding.duplicateOf || finding.id,
    duplicateReason: finding.duplicateReason,
    observedAt: finding.observedAt,
    regressionOf: finding.regressionOf,
    title: finding.title,
    severity: finding.severity,
    status: finding.status,
    verificationStatus: findingVerificationLabel(finding),
    verificationRunId: finding.verificationRunId,
    verifiedAt: finding.verifiedAt,
    surface: reportUrl(finding.surface, clean) || clean(finding.surface),
    expected: finding.expected,
    basis: finding.basis,
    actual: finding.actual,
    steps: finding.steps,
    ...(finding.impact ? { impact: finding.impact } : {}),
    ...(finding.rootCause ? { rootCause: finding.rootCause } : {}),
    ...(finding.sourceCode ? { sourceCode: finding.sourceCode } : {}),
    ...(finding.suggestedFix ? { suggestedFix: finding.suggestedFix } : {}),
    ...(finding.note ? { note: finding.note } : {}),
    evidenceIds: finding.evidenceIds,
    verification: finding.verification,
  });
}
export function evidenceScreenshot(evidence: Evidence): Buffer {
  return Buffer.from(
    screenshotSchema.parse(evidence.observation.screenshot).data,
    "base64",
  );
}

// Call only for Lux records, not target response objects. These fields identify
// records or control execution; they are not text returned by the target.
function redactRequestBody(
  body: string,
  headers: unknown,
  secrets: string[],
): string {
  try {
    const parsed = JSON.parse(body);
    const safe = JSON.stringify(redact(parsed, secrets));
    return safe === JSON.stringify(parsed) ? body : safe;
  } catch {
    /* A request body can use form encoding instead of JSON. */
  }
  const contentType =
    headers && typeof headers === "object"
      ? Object.entries(headers).find(
          ([key]) => key.toLowerCase() === "content-type",
        )?.[1]
      : undefined;
  if (
    (typeof contentType === "string" &&
      contentType.startsWith("application/x-www-form-urlencoded")) ||
    (!contentType && /^[^=&\s]+=[\s\S]*$/.test(body))
  ) {
    const fields = [...new URLSearchParams(body)];
    const safe = fields.map(
      ([key, value]) =>
        [key, redact({ [key]: value }, secrets)[key]!] as [string, string],
    );
    return safe.every((entry, index) => entry[1] === fields[index]![1])
      ? body
      : new URLSearchParams(safe).toString();
  }
  return redact(body, secrets);
}

// Hosts and route syntax are metadata. A credential is private when used as a
// complete path component or as query/fragment data, not when a letter happens
// to occur in a host or route name. Keep redacted URLs valid and replayable.
function redactRecordUrl(value: unknown, secrets: string[]): unknown {
  if (typeof value !== "string") return redact(value, secrets);
  try {
    const url = new URL(value, "https://redaction.invalid");
    if (!["https:", "http:"].includes(url.protocol))
      return redact(value, secrets);
    const before = url.href;
    if (url.username) url.username = "[redacted]";
    if (url.password) url.password = "[redacted]";
    url.pathname = url.pathname
      .split("/")
      .map((segment) => {
        const decoded = decodeURIComponent(segment);
        const safe = redact(
          decoded,
          secrets.filter((secret) => secret === decoded),
        );
        return safe === decoded ? segment : encodeURIComponent(safe);
      })
      .join("/");
    const entries = [...url.searchParams];
    const safe = entries.map(
      ([key, item]) =>
        [key, redact({ [key]: item }, secrets)[key]!] as [string, string],
    );
    if (safe.some((entry, index) => entry[1] !== entries[index]![1]))
      url.search = new URLSearchParams(safe).toString();
    if (url.hash) {
      const fragment = decodeURIComponent(url.hash.slice(1));
      const clean = redact(fragment, secrets);
      if (clean !== fragment) url.hash = encodeURIComponent(clean);
    }
    if (url.href === before) return value;
    return /^[a-z][a-z0-9+.-]*:/i.test(value)
      ? url.href
      : url.pathname + url.search + url.hash;
  } catch {
    return redact(value, secrets);
  }
}

export function redactRecord<T extends object>(
  record: T,
  secrets: string[] = [],
): T {
  const clean = redact(record, secrets);
  if ("trace" in record && record.trace) {
    const trace = traceStepSchema.parse(record.trace);
    (clean as Record<string, unknown>).trace = {
      ...trace,
      name: redact(trace.name, secrets),
      ...(trace.preview ? { preview: redact(trace.preview, secrets) } : {}),
    };
  }
  if ("details" in record) {
    // Text is redacted before the runner applies storage length limits.
    const parsed = activityDetailsSchema
      .extend({ description: z.string().optional() })
      .safeParse(record.details);
    if (parsed.success) {
      (clean as Record<string, unknown>).details = {
        ...parsed.data,
        ...(parsed.data.description !== undefined
          ? { description: redact(parsed.data.description, secrets) }
          : {}),
      };
    }
  }
  for (const key of ["url", "verifyUrl", "surface"])
    if (Object.hasOwn(record, key))
      (clean as Record<string, unknown>)[key] = redactRecordUrl(
        (record as Record<string, unknown>)[key],
        secrets,
      );
  if ("body" in record && typeof record.body === "string")
    (clean as Record<string, unknown>).body = redactRequestBody(
      record.body,
      undefined,
      secrets,
    );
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
    if (action.headers && typeof action.headers === "object") {
      const headers = safe.headers as Record<string, unknown>;
      for (const [key, value] of Object.entries(action.headers))
        if (key.toLowerCase() === "content-type") headers[key] = value;
    }
    if ("url" in action) safe.url = redactRecordUrl(action.url, secrets);
    if (typeof action.body === "string") {
      safe.body = redactRequestBody(action.body, action.headers, secrets);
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
  return {
    success: true,
    output: JSON.stringify(records(output)),
    ...("imageEvidenceIds" in result && result.imageEvidenceIds !== undefined
      ? { imageEvidenceIds: toolImageIdsSchema.parse(result.imageEvidenceIds) }
      : {}),
  };
}

// Redact text, but preserve validated image bytes. Text replacement corrupts JPEG data.
// The longest page or response text one evidence record keeps.
export const MAX_EVIDENCE_BODY = 30000;
export function redactEvidence<T extends { observation: Observation }>(
  evidence: T,
  secrets: string[] = [],
): T {
  const { screenshot, recording, ...observation } = evidence.observation;
  const clean = redactRecord({ ...evidence, observation }, secrets);
  if (recording !== undefined)
    clean.observation.recording = recordingSchema.parse(recording);
  // Hiding a short secret makes the text longer, so cut it again.
  const { body } = clean.observation;
  if (typeof body === "string" && body.length > MAX_EVIDENCE_BODY) {
    clean.observation.body = body.slice(0, MAX_EVIDENCE_BODY);
    clean.observation.bodyTruncated = true;
  }
  if (observation.url !== undefined)
    clean.observation.url = redactRecordUrl(observation.url, secrets) as string;
  if (screenshot !== undefined)
    clean.observation.screenshot = screenshotSchema.parse(screenshot);
  return clean;
}
