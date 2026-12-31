import { ZodError } from "zod";
import { redact, specificIssues } from "./domain.ts";

// Lux wrote this text, so it can be shown and logged. The JSON parser's own
// messages quote the report.
class ReportFormatError extends SyntaxError {}

// What is wrong with a rejected report: the field, or the place in the JSON.
export function agentReportProblem(error: Error) {
  if (error instanceof ZodError)
    return specificIssues(error)
      .map((issue) => `${issue.path.join(".") || "report"}: ${issue.message}`)
      .join("; ");
  if (error instanceof ReportFormatError) return error.message;
  if (/^Unexpected end|^Unterminated string/.test(error.message))
    return "The JSON ends too early.";
  const place = /\((line \d+ column \d+)\)$/.exec(error.message)?.[1];
  return place
    ? `The JSON has an error at ${place.replace(" column", ", column")}.`
    : "The JSON has an error.";
}

// Without a JSON block, the report is the one object that starts a line. Notes
// around it are ignored. Two such objects are ambiguous.
function unfencedReport(answer: string) {
  const objects = /^\{\s*"/gm;
  const start = objects.exec(answer)?.index;
  if (start === undefined) {
    if (!answer.startsWith("{"))
      throw new ReportFormatError("The answer has no JSON report.");
    return answer;
  }
  const tokens = /"(?:[^"\\]|\\.)*"|[{}]/g;
  tokens.lastIndex = start;
  let depth = 0;
  for (let token = tokens.exec(answer); token; token = tokens.exec(answer)) {
    if (token[0] === "{") depth++;
    else if (token[0] === "}" && --depth === 0) break;
  }
  const end = tokens.lastIndex;
  // Cut off: let the JSON parser say so.
  if (!end) return answer;
  objects.lastIndex = end;
  if (!/^[ \t]*(?:\r?\n|$)/.test(answer.slice(end)) || objects.test(answer))
    throw new ReportFormatError("The report must contain one JSON object.");
  return answer.slice(start, end);
}

// The report is the whole answer, its one JSON block, or its one JSON object.
// Agents often explain the report in prose or show command output in blocks of
// their own; that text is not part of the report. Two JSON blocks are ambiguous.
// A fence marker must start a line, which JSON content cannot do. Some models
// put the closing marker right after the last brace, so it gets its own line.
// JSON cannot end a line with a marker either: text stays inside its quotes.
export function agentReportJSON(answer: string) {
  const trimmed = answer.trim().replace(/\}[ \t]*```[ \t]*$/gm, "}\n```");
  const fences = [...trimmed.matchAll(/^```(.*)$/gm)];
  if (!fences.length) return unfencedReport(trimmed);
  const labels = fences.map((fence) => fence[1]!.trim());
  const open = labels.indexOf("json");
  // An unlabeled block is the report only when it is the only block.
  const start = open < 0 && fences.length === 2 && !labels[0] ? 0 : open;
  // The other blocks only show output: the report can stand beside them.
  if (start < 0 && fences.length % 2 === 0)
    return unfencedReport(trimmed.replace(/^```[^]*?^```.*$/gm, ""));
  const close = fences[start + 1];
  if (
    start < 0 ||
    labels.lastIndexOf("json") !== open ||
    !close ||
    labels[start + 1]
  )
    throw new ReportFormatError("The report must contain one JSON block.");
  return trimmed.slice(
    fences[start]!.index + fences[start]![0].length,
    close.index,
  );
}

// Removes secrets from an answer. Quoted code often has text such as token="x",
// where redacting the JSON itself would remove an escape and break the report.
export function redactReport(answer: string, secrets: string[]) {
  let report: unknown;
  try {
    report = JSON.parse(agentReportJSON(answer));
  } catch {
    return redact(answer, secrets);
  }
  return JSON.stringify(redact(report, secrets));
}
