// Run log values the browser needs. Keep zod out of this file: the web app
// loads it with the first page.
export const RUN_LOG_TYPES = [
  "page",
  "network",
  "http",
  "agent",
  "report",
  "file",
  "other",
] as const;
export const RUN_LOG_STATUSES = ["2xx", "3xx", "4xx", "5xx"] as const;
export const RUN_LOG_PAGE = { default: 100, max: 200 } as const;

/** The status range a response falls in. */
export function runLogStatus(status: number | undefined) {
  if (status === undefined || status < 200 || status > 599) return undefined;
  return `${Math.floor(status / 100)}xx` as (typeof RUN_LOG_STATUSES)[number];
}
