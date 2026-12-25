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
    // How the data was made, and its limits, travel with it.
    method: section(page, "How we checked"),
    reports: downloadRows(),
  });
}
