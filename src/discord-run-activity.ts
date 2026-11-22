import { createHash } from "node:crypto";
import type { Activity } from "./domain.ts";

// Public activity is already reduced to saved, redacted tool-result summaries.
// Do not forward provider traces, raw tool inputs, or unstructured error text.
export function recordedRunActivity(events: readonly Activity[] = []) {
  return events
    .filter((event) => event.details?.outcome === "recorded")
    .sort(
      (a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0),
    );
}
export function discordThreadChannel(url?: string | null) {
  return /^https:\/\/discord\.com\/channels\/\d{17,22}\/(\d{17,22})$/.exec(
    url || "",
  )?.[1];
}

export const discordActivityReceipt = (runId: string) =>
  createHash("sha256").update(`${runId}:activity`).digest("hex").slice(0, 25);

export const discordFindingReceipt = (runId: string) =>
  createHash("sha256").update(`${runId}:final`).digest("hex").slice(0, 25);
