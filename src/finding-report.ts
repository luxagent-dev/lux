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

// Redact text, but preserve validated image bytes. Text replacement corrupts JPEG data.
export function redactEvidence<T extends { observation: Observation }>(
  evidence: T,
  secrets: string[] = [],
): T {
  const { screenshot, ...observation } = evidence.observation;
  const clean = redact({ ...evidence, observation }, secrets);
  if (screenshot !== undefined)
    clean.observation.screenshot = screenshotSchema.parse(screenshot);
  return clean;
}
