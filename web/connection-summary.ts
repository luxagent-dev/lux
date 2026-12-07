// What the Connections list shows for one service. Each panel owns its own
// status request and reports the result here, so the list never asks twice.
export type ConnectionSummary =
  | { state: "loading" }
  | { state: "unavailable" }
  | { state: "hidden" }
  | { state: "connected"; detail: string }
  | { state: "attention"; detail: string }
  | { state: "off"; detail: string };

export type ReportSummary = (summary: ConnectionSummary) => void;

export const summaryDetail = (summary: ConnectionSummary) =>
  summary.state === "loading"
    ? "Loading…"
    : summary.state === "unavailable"
      ? "Status unavailable"
      : summary.state === "hidden"
        ? ""
        : summary.detail;
