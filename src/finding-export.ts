import { messageLinks } from "./message-links.ts";
import { appOrigin } from "./agent-oauth.ts";
import { ensure, redact } from "./domain.ts";
import { validFindingDates } from "./finding-dates.ts";
import { findingQueueQueryBaseSchema } from "./finding-query.ts";
import { listFindingQueue } from "./finding-queue.ts";
import { findingReportFields } from "./finding-report.ts";
import type { PostgresStore } from "./postgres.ts";

const MAX_ROWS = 5000;
const PAGE = 100;
const columns = [
  "Finding ID",
  "Title",
  "Project",
  "Severity",
  "Status",
  "State",
  "Priority",
  "Assignee",
  "Tags",
  "Surface",
  "Expected",
  "Actual",
  "Steps",
  "Impact",
  "Suggested fix",
  "Note",
  "Not a bug",
  "Observations",
  "Created",
  "Link",
];
export const findingExportQuerySchema = findingQueueQueryBaseSchema
  .omit({ page: true, pageSize: true })
  .refine(validFindingDates, "Choose a valid created date range.");

// Spreadsheets run cells that start with = + - @ or a control character as
// formulas. A leading apostrophe keeps the text literal in Excel, Sheets and
// Numbers. Quoting every cell keeps commas, quotes and newlines in one cell.
export function csvCell(value: unknown) {
  let text = value === undefined || value === null ? "" : String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return `"${text.replaceAll('"', '""')}"`;
}

// Uses the inbox query, so an export matches what the reader can filter and
// see. Reads pages of the existing listing in sequence; no extra query path.
export async function exportFindingQueue(
  store: PostgresStore,
  raw: unknown,
  reader: string,
) {
  const query = findingExportQuerySchema.parse(raw);
  const first = await listFindingQueue(
    store,
    { ...query, page: 1, pageSize: PAGE },
    reader,
  );
  ensure(
    first.total <= MAX_ROWS,
    `Narrow the filters to export at most ${MAX_ROWS.toLocaleString("en-US")} findings.`,
    413,
  );
  const items = [...first.items];
  for (let page = 2; items.length < first.total; page++) {
    const next = await listFindingQueue(
      store,
      { ...query, page, pageSize: PAGE },
      reader,
    );
    if (!next.items.length) break;
    items.push(...next.items);
  }
  const states = new Map(
    first.workflow.map((state) => [state.key, state.name]),
  );
  const origin = appOrigin();
  const links = await messageLinks(
    origin,
    "export",
    store,
    items.map((item) => item.duplicateOf || item.id),
  );
  const rows = items.map((item) => {
    const safe = findingReportFields(item);
    return [
      item.id,
      safe.title,
      item.projectName,
      item.severity,
      item.status,
      states.get(item.queueState) || item.queueState,
      item.priority,
      item.assigneeId || "",
      (item.tags || []).join(", "),
      safe.surface,
      safe.expected,
      safe.actual,
      safe.steps,
      safe.impact,
      safe.suggestedFix,
      safe.note,
      redact(item.notABugReason),
      item.observationCount,
      item.createdAt,
      links.url("finding", item.duplicateOf || item.id),
    ];
  });
  const body = [
    columns.join(","),
    ...rows.map((row) => row.map(csvCell).join(",")),
  ].join("\r\n");
  const date = new Date().toISOString().slice(0, 10);
  return new Response(`${body}\r\n`, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="lux-findings-${date}.csv"`,
      "Cache-Control": "no-store",
    },
  });
}
