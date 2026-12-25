import { DOWNLOADS, downloadRows } from "../accuracy-data.ts";
import { readPage } from "../content.ts";

export const dynamic = "force-static";

const cell = (value: string) => `"${value.replaceAll('"', '""')}"`;

export function GET() {
  const rows = downloadRows(readPage("accuracy"));
  const lines = [Object.keys(rows[0]!), ...rows.map(Object.values<string>)].map(
    (row) => row.map(cell).join(","),
  );
  // Excel reads the file as UTF-8 only when it starts with this mark.
  return new Response(`\uFEFF${lines.join("\r\n")}\r\n`, {
    headers: {
      "content-type": `${DOWNLOADS.CSV.type}; charset=utf-8`,
      "content-disposition": 'attachment; filename="lux-accuracy.csv"',
    },
  });
}
