import type { Evidence } from "../src/domain.ts";
import { describeEvidence } from "./model.ts";

const text = (value: unknown) => (typeof value === "string" ? value : "");
const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
export function traceContent(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}
// A preview can end inside a JSON object. Show a complete instruction when it
// is present. Keep the remaining context in the saved content disclosure.
function previewText(value = "") {
  if (!/^\s*[[{]/.test(value)) return value;
  const instruction = text(object(traceContent(value)).instruction);
  if (instruction) return instruction;
  const match = value.match(/"instruction"\s*:\s*("(?:[^"\\]|\\.)*")/);
  if (!match?.[1]) return "";
  try {
    return text(JSON.parse(match[1]));
  } catch {
    return "";
  }
}

const state = (value: string) => {
  const label = value.replaceAll("_", " ");
  return label.charAt(0).toUpperCase() + label.slice(1);
};

// Describe saved facts only. A successful action does not prove a test passed.
// List rows can use linked evidence without fetching every private payload.
export function describeTrace(item: Evidence, related: Evidence[] = []) {
  const step = item.trace;
  const body = object(traceContent(item.observation.body));
  const wrapped = object(traceContent(body.result ?? body.output));
  const result = typeof wrapped.success === "boolean" ? wrapped : {};
  const value = traceContent(result.output ?? body.output);
  const returned = object(value);
  const evidence =
    item.kind !== "trace"
      ? item
      : typeof returned.id === "string" &&
          typeof returned.runId === "string" &&
          typeof returned.kind === "string" &&
          returned.action &&
          typeof returned.action === "object" &&
          !Array.isArray(returned.action) &&
          returned.observation &&
          typeof returned.observation === "object" &&
          !Array.isArray(returned.observation)
        ? (returned as unknown as Evidence)
        : related.find(
            (row) =>
              row.kind === (step?.name === "http" ? "network" : step?.name),
          );
  const args = object(traceContent(body.arguments));
  const observation = evidence?.observation || item.observation;
  const description = evidence ? describeEvidence(evidence) : undefined;
  const command =
    body.type === "command_execution" || step?.name === "command execution";
  const error =
    text(result.error) ||
    text(observation.error) ||
    text(body.error) ||
    text(object(body.error).message);
  const exitCode = command ? body.exit_code : observation.exitCode;
  const failed =
    step?.status === "failed" ||
    Boolean(error) ||
    (typeof observation.status === "number" && observation.status >= 400) ||
    (typeof exitCode === "number" && exitCode !== 0) ||
    Boolean(observation.blocked?.length);
  let action = description?.action || step?.name || "Recorded action";
  if (description?.action === "Navigate") action = "Open page";
  if (command) action = "Run command";
  else if (step?.type === "tool" && !evidence)
    action =
      body.type === "function_call_output"
        ? "Tool result"
        : (
            {
              candidate: "Propose finding",
              coverage: "Record coverage",
              inspect_run: "Read run evidence",
              register_cleanup: "Record resource for cleanup",
              finish: "Finish run",
            } as Record<string, string>
          )[text(body.name) || step.name] ||
          `Call ${(text(body.name) || step.name).replaceAll("_", " ")}`;
  const target =
    (description?.target !== "Target not saved" ? description?.target : "") ||
    text(args.url) ||
    text(args.selector);
  const parts =
    step?.type === "message"
      ? body.content
      : step?.type === "reasoning"
        ? body.summary
        : undefined;
  const prose = Array.isArray(parts)
    ? parts
        .map((part) => text(object(part).text))
        .filter(Boolean)
        .join("\n")
    : "";
  const message = prose ? traceContent(prose) : undefined;
  const output = prose
    ? text(object(message).instruction) || message
    : evidence
      ? traceContent(evidence.observation.body)
      : result.output !== undefined ||
          command ||
          body.type === "function_call_output"
        ? value
        : step?.type === "session"
          ? body.task
          : undefined;
  return {
    action,
    target: target || "",
    preview: previewText(step?.preview),
    result: error
      ? error
      : typeof exitCode === "number"
        ? `Exit code ${exitCode}`
        : step?.status === "failed"
          ? "Failed"
          : (!description?.result ||
                description.result === "Action recorded") &&
              evidence?.kind === "browser"
            ? "Page recorded"
            : description?.result ||
              (step?.status === "completed" &&
              (step.type === "message" || step.type === "reasoning")
                ? ""
                : state(step?.status || "recorded")),
    failed,
    output:
      typeof output === "string" &&
      /^\s*<(?:!doctype|\?xml|html\b)/i.test(output)
        ? undefined
        : output,
    durationMs:
      step?.startedAt !== undefined && step.endedAt !== undefined
        ? Math.max(0, step.endedAt - step.startedAt)
        : typeof body.duration_ms === "number" &&
            Number.isFinite(body.duration_ms) &&
            body.duration_ms >= 0
          ? body.duration_ms
          : undefined,
  };
}
