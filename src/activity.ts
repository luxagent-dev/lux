import type { Activity, Run } from "./domain.ts";
import type { ToolResult } from "./provider.ts";

const labels: Record<string, string> = {
  coverage: "Test plan update",
  http_request: "HTTP request",
  browser: "Browser action",
  mcp: "MCP tool call",
  computer: "Software command",
  inspect_run: "Run review",
  known_findings: "Known bug review",
  register_cleanup: "Cleanup registration",
  candidate: "Finding submitted for verification",
  report_finding: "Suspected issue report",
  verdict: "Finding verification",
  finish: "Completion request",
  report_blocker: "Blocker reported",
};

// Select recorded result fields only. Never copy raw tool inputs, headers,
// response bodies, or credential values into the activity feed.
export function toolActivity(
  run: Pick<Run, "id" | "phase">,
  tool: string,
  result: ToolResult,
): Omit<Activity, "id" | "createdAt"> {
  const label = labels[tool] || "Tool call";
  const details: NonNullable<Activity["details"]> = {
    tool: Object.hasOwn(labels, tool)
      ? (tool as NonNullable<Activity["details"]>["tool"])
      : "unknown",
    phase: run.phase,
    outcome: result.success ? "recorded" : "failed",
    evidenceIds: [],
  };
  let message = result.success
    ? `${label} recorded.`
    : `${label} failed: ${result.error}`;
  if (!result.success) details.description = result.error;
  else {
    const output = JSON.parse(result.output || "null");
    if (tool === "coverage" && output) {
      details.description = output.description;
      details.coverageStatus = output.status;
      details.evidenceIds = output.evidenceIds;
      const status: Record<string, string> = {
        planned: "Added to test plan",
        passed: "Test passed",
        blocked: "Test blocked",
        bug: "Confirmed bug recorded",
      };
      message = `${status[output.status] || "Test plan updated"}: ${output.description}`;
    } else if (tool === "verdict" && output?.reviewRequired) {
      message =
        "Bug history changed. Compare the latest reports before publishing.";
      details.description = output.instruction;
    } else if (
      ["candidate", "report_finding", "verdict"].includes(tool) &&
      output
    ) {
      message = `${tool === "report_finding" ? "Suspected issue reported" : tool === "candidate" ? "Finding awaiting verification" : `Finding ${output.status}`}: ${output.title}`;
      details.description =
        output.verification ||
        "This finding has not yet been independently verified.";
      details.evidenceIds = output.evidenceIds;
    } else if (
      ["http_request", "browser", "mcp", "computer"].includes(tool) &&
      output
    ) {
      details.evidenceIds = [output.id];
      const action =
        tool === "http_request"
          ? output.action?.method
          : tool === "computer"
            ? output.action?.program
            : output.action?.action;
      const status = output.observation?.status;
      let path = "";
      try {
        const url = new URL(output.observation?.url);
        if (["http:", "https:"].includes(url.protocol))
          path = ` ${url.pathname}`;
      } catch {
        /* MCP results need not have a URL. */
      }
      message = `${label}${action ? ` (${action})` : ""}${path} recorded${status ? `: HTTP ${status}` : "."}`;
      if (
        output.observation?.contractChecks?.some(
          (check: { result: string }) => check.result === "mismatch",
        )
      )
        message += " Possible OpenAPI contract mismatch.";
      details.description =
        "An action was recorded. This does not mean the test passed. Open the evidence to inspect the request, result, and any contract check.";
    }
  }
  return {
    runId: run.id,
    message,
    details,
  };
}
