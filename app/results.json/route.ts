import { section } from "../content.ts";
import { downloadRows, resultsDates, resultsPage } from "../results-data.ts";
import { siteOrigin } from "../site-origin.ts";

export const dynamic = "force-static";

export function GET() {
  const page = resultsPage();
  return Response.json({
    title: page.title,
    url: `${siteOrigin}/results`,
    publisher: "Lux",
    ...resultsDates(),
    summary: page.description,
    // The limits travel with the data.
    limits: section(page, "What this does not tell you"),
    reports: downloadRows(),
  });
}
