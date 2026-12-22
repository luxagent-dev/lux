import type { Activity, Evidence, Run } from "./domain.ts";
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
  report_finding: "Finding submitted for verification",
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
        bug: "Bug recorded",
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
      message = `${tool === "report_finding" || tool === "candidate" ? "Finding awaiting verification" : `Finding ${output.status}`}: ${output.title}`;
      details.description =
        output.verification ||
        "This finding has not yet been independently verified.";
      details.evidenceIds = output.evidenceIds;
    } else if (
      ["http_request", "browser", "mcp", "computer"].includes(tool) &&
      output
    ) {
      details.evidenceIds = [output.id];
      message = evidenceActivityMessage(tool, output);
    }
  }
  return {
    runId: run.id,
    message,
    details,
  };
}

// Use only saved, redacted observations. Never include entered values or raw selectors.
function evidenceActivityMessage(
  tool: string,
  evidence: Pick<Evidence, "action" | "observation">,
): string {
  const { action, observation } = evidence;
  let path = "";
  try {
    const url = new URL(observation.url!);
    if (["http:", "https:"].includes(url.protocol)) path = url.pathname;
  } catch {
    /* Some actions have no page URL. */
  }
  const target =
    typeof observation.targetLabel === "string" && observation.targetLabel
      ? `“${observation.targetLabel}”`
      : "";
  let message: string;
  if (tool === "browser") {
    const page = path || "the page";
    const control =
      target || (path ? `a control on ${path}` : "a page control");
    const point = !target && action.x !== undefined;
    const messages: Record<string, string> = {
      navigate: `Opened ${page}`,
      click: point ? `Clicked a point on ${page}` : `Clicked ${control}`,
      double_click: point
        ? `Double-clicked a point on ${page}`
        : `Double-clicked ${control}`,
      drag: point ? `Dragged on ${page}` : `Dragged ${control}`,
      back: `Went back to ${page}`,
      fill: `Filled ${control}`,
      select: `Selected an option in ${control}`,
      hover: `Hovered over ${control}`,
      inspect: `Inspected ${page}`,
      accessibility: `Inspected accessibility on ${page}`,
      screenshot: `Captured a screenshot of ${page}`,
      reload: `Reloaded ${page}`,
      press: `Pressed a key on ${page}`,
      scroll: `Scrolled ${page}`,
      wait: `Finished waiting on ${page}`,
      resize: `Resized the browser`,
      clipboard: "Read the clipboard",
      tab: `Switched to ${page}`,
      close_tab: "Closed a browser tab",
      accept_dialog: "Accepted the browser dialog",
      dismiss_dialog: "Dismissed the browser dialog",
    };
    message = messages[String(action.action)] || `Used the browser on ${page}`;
  } else if (tool === "http_request") {
    message = `${action.method || "Requested"} ${path || "the endpoint"}${observation.status !== undefined ? ` returned HTTP ${observation.status}` : ""}`;
  } else if (tool === "computer") {
    message = `Ran ${action.program || "a command"}${observation.exitCode !== undefined ? ` (exit code ${observation.exitCode})` : ""}`;
  } else {
    message = action.tool ? `Called ${action.tool}` : "Called a connected tool";
  }
  if (observation.contractChecks?.some((check) => check.result === "mismatch"))
    message += ". Response differs from the API specification.";
  return message;
}

// Present older runs with the same language without rewriting saved evidence.
export function displayActivity(
  events: Activity[],
  evidence: Evidence[],
): Activity[] {
  const byId = new Map(evidence.map((item) => [item.id, item]));
  const represented = new Set(
    events
      .filter((event) =>
        ["browser", "http_request"].includes(event.details?.tool || ""),
      )
      .flatMap((event) => event.details?.evidenceIds || []),
  );
  const observations: Activity[] = evidence
    .filter(
      (item) =>
        ["browser", "http"].includes(item.kind) && !represented.has(item.id),
    )
    .map((item) => ({
      id: item.id,
      runId: item.runId,
      createdAt: item.createdAt,
      message: evidenceActivityMessage(
        item.kind === "http" ? "http_request" : "browser",
        item,
      ),
      details: {
        tool: item.kind === "http" ? "http_request" : "browser",
        phase: item.phase,
        outcome: "recorded",
        evidenceIds: [item.id],
      },
    }));
  const displayed = events.map((event) => {
    const legacy =
      /^(Browser action|HTTP request|MCP tool call|Software command)(?: \(([^)]*)\))?(?: (\/\S*))? recorded(?:\.|: HTTP (\d+))/.exec(
        event.message,
      );
    if (!legacy) return event;
    const legacyTools: Record<string, string> = {
      "Browser action": "browser",
      "HTTP request": "http_request",
      "MCP tool call": "mcp",
      "Software command": "computer",
    };
    const tool = event.details?.tool || legacyTools[legacy[1]!]!;
    const saved = event.details?.evidenceIds
      .map((id) => byId.get(id))
      .find(Boolean);
    const fallback = {
      action: { action: legacy[2], method: legacy[2], program: legacy[2] },
      observation: {
        url: legacy[3] ? `https://activity.invalid${legacy[3]}` : undefined,
        ...(legacy[4] ? { status: Number(legacy[4]) } : {}),
      },
    };
    const details = event.details ? { ...event.details } : undefined;
    if (
      details?.description?.startsWith(
        "An action was recorded. This does not mean the test passed.",
      )
    )
      delete details.description;
    let message = evidenceActivityMessage(tool, saved || fallback);
    if (
      event.message.includes("Possible OpenAPI contract mismatch.") &&
      !message.includes("Response differs from the API specification.")
    )
      message += ". Response differs from the API specification.";
    return {
      ...event,
      message,
      ...(details ? { details } : {}),
    };
  });
  return [...displayed, ...observations].sort(
    (a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt),
  );
}
