import type { Evidence } from "./domain.ts";

// Describe only saved facts. An action or HTTP response does not prove a test passed.
export function describeEvidence(
  evidence: Pick<Evidence, "kind" | "action" | "observation">,
) {
  const { action, observation, kind } = evidence;
  const text = (value: unknown) => (typeof value === "string" ? value : "");
  const verbs: Record<string, string> = {
    navigate: "Navigate",
    inspect: "Inspect page",
    accessibility: "Read page controls",
    click: "Click",
    double_click: "Double-click",
    drag: "Drag",
    back: "Go back",
    fill: "Fill field",
    press: "Press key",
    reload: "Reload page",
    screenshot: "Capture screenshot",
    resize: "Resize window",
    scroll: "Scroll",
    hover: "Hover",
    select: "Select option",
    clipboard: "Read clipboard",
    tab: "Switch tab",
    close_tab: "Close tab",
  };
  const statusNames: Record<number, string> = {
    200: "OK",
    201: "Created",
    204: "No content",
    400: "Bad request",
    401: "Unauthorized",
    403: "Forbidden",
    404: "Not found",
    429: "Too many requests",
    500: "Internal server error",
    502: "Bad gateway",
    503: "Service unavailable",
  };
  const error = text(observation.error);
  const status = observation.status;
  const contractResult = observation.contractChecks?.some(
    (check) => check.result === "mismatch",
  )
    ? "Contract mismatch · "
    : observation.contractChecks?.some((check) => check.result === "partial")
      ? "Contract partly checked · "
      : "";
  return {
    action:
      text(action.method) ||
      (kind === "computer" ? `Run ${text(action.program)}` : "") ||
      verbs[text(action.action)] ||
      text(action.action) ||
      (kind === "mcp" ? "Call tool" : "Recorded action"),
    target:
      text(observation.targetLabel) ||
      text(action.selector) ||
      text(action.url) ||
      text(observation.url) ||
      text(action.tool) ||
      "Target not saved",
    result: error
      ? `Failed: ${error}`
      : typeof status === "number"
        ? `${contractResult}HTTP ${status}${statusNames[status] ? ` · ${statusNames[status]}` : ""}`
        : typeof observation.exitCode === "number"
          ? `Exit code ${observation.exitCode}`
          : observation.blocked?.length
            ? `${observation.blocked.length} ${observation.blocked.length === 1 ? "request" : "requests"} blocked`
            : "",
  };
}
