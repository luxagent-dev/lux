import { z } from "zod";
import type { Finding } from "./domain.ts";
import type { Storage } from "./storage.ts";

export const findingReadSchema = z.object({}).strict();

// unread + successfully displayed content -> read. Reopening is idempotent.
// Reading never changes verification, queue state, or fix-review decisions.
export async function markFindingRead(
  store: Storage,
  id: string,
  reader: string,
) {
  return store.transaction(async () => {
    const finding = await store.get("finding", id);
    const readAt = finding.readBy?.[reader] || new Date().toISOString();
    if (!finding.readBy?.[reader])
      await store.update("finding", id, {
        readBy: { ...finding.readBy, [reader]: readAt },
      });
    return { id, readAt };
  });
}
export function presentFinding<T extends Finding>(finding: T, reader: string) {
  const { readBy, ...visible } = finding;
  return {
    ...visible,
    verificationStatus: findingVerificationLabel(finding),
    ...(readBy?.[reader] ? { readAt: readBy[reader] } : {}),
  };
}
export function failureSurface(value: string): {
  label: string;
  href?: string;
} {
  try {
    const url = new URL(value);
    if (
      !["https:", "http:"].includes(url.protocol) ||
      url.username ||
      url.password
    )
      return {
        label: ["https:", "http:"].includes(url.protocol)
          ? "Target URL unavailable"
          : value,
      };
    for (const key of Array.from(url.searchParams.keys()))
      if (
        /token|secret|password|credential|authorization|api[_-]?key|signature|session|code/i.test(
          key,
        )
      )
        url.searchParams.delete(key);
    if (
      /token|secret|password|credential|authorization|api[_-]?key|signature|session|code=/i.test(
        url.hash,
      )
    )
      url.hash = "";
    return {
      label: url.host + url.pathname + url.search + url.hash,
      href: url.href,
    };
  } catch {
    return { label: value || "Target not recorded" };
  }
}
// A verified finding with a suggested fix opens to that fix; otherwise to its
// report. Suspected findings are not yet verified, so their fix is not offered
// as the thing to review.
export function findingReviewLabel(
  finding?: Partial<Pick<Finding, "status" | "suggestedFix">>,
) {
  return finding?.suggestedFix && finding.status !== "suspected"
    ? "Review fix"
    : "Review report";
}

// Reproduction during the original run is a report. A completed separate check
// carries verificationRunId; raw legacy statuses stay compatible with clients.
export function findingVerificationLabel(
  finding: Partial<Pick<Finding, "status" | "verificationRunId">>,
) {
  if (finding.verificationRunId) return "verified";
  if (["suspected", "confirmed"].includes(finding.status || ""))
    return "reported";
  return finding.status || "reported";
}
