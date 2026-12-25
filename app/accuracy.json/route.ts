import { downloadRows, studyDates } from "../accuracy-data.ts";
import { readPage, section } from "../content.ts";
import { siteOrigin } from "../site-origin.ts";

export const dynamic = "force-static";

export function GET() {
  const page = readPage("accuracy");
  return Response.json({
    title: page.title,
    url: `${siteOrigin}/accuracy`,
    publisher: "Lux",
    ...studyDates(page),
    summary: page.description,
    // The limits travel with the data.
    limits: section(page, "What this does not tell you"),
    reports: downloadRows(page),
  });
}
