import { readPage, section, table, type ContentPage } from "./content.ts";
import { RESULTS, type Report } from "./reports.ts";
import { siteOrigin } from "./site-origin.ts";

// The accuracy page, its downloads, and its structured data all read the
// reports from the one table in content/accuracy.md, so they can't disagree.
export const DOWNLOADS = {
  CSV: { path: "/accuracy.csv", type: "text/csv" },
  JSON: { path: "/accuracy.json", type: "application/json" },
} as const;

export function readReports(page: ContentPage): Report[] {
  return table(section(page, "Every report")).map((row, index) => {
    const result = row.Result!.toLowerCase();
    const severity = row.Severity!.toLowerCase();
    if (!(result in RESULTS) || !["low", "medium"].includes(severity))
      throw new Error(`Report ${index + 1} has an unknown result or severity.`);
    return {
      id: String(index),
      title: row.Report!,
      app: row.App!,
      severity: severity as Report["severity"],
      result: result as Report["result"],
      saw: row["What the replay showed"]!,
      why: row.Why!,
      wrongDetail: row["Wrong detail"] || undefined,
      replay: /\((.+)\)/.exec(row.Replay!)?.[1],
    };
  });
}

// What a download holds for each report.
export const downloadRows = (page: ContentPage) =>
  readReports(page).map((report) => ({
    report: report.title,
    app: report.app,
    severity: report.severity,
    result: report.result,
    replay_showed: report.saw,
    why: report.why,
    wrong_detail: report.wrongDetail ?? "",
    replay_url: report.replay ? siteOrigin + report.replay : "",
  }));

/** The days the study was published and last changed, as YYYY-MM-DD. */
export function studyDates(page: ContentPage) {
  const { published, updated } = page.data;
  for (const day of [published, updated])
    if (typeof day !== "string" || !/^\d{4}-\d\d-\d\d$/.test(day))
      throw new Error("content/accuracy.md needs published and updated days.");
  return { published: published as string, updated: updated as string };
}

export function studyStructuredData() {
  const page = readPage("accuracy");
  const { published, updated } = studyDates(page);
  const url = `${siteOrigin}/accuracy`;
  const lux = {
    "@type": "Organization",
    "@id": `${siteOrigin}/#organization`,
    name: "Lux",
    url: `${siteOrigin}/`,
  };
  const shared = {
    description: page.description,
    url,
    datePublished: published,
    dateModified: updated,
    inLanguage: "en",
    isAccessibleForFree: true,
    publisher: lux,
  };
  return {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "Article",
        "@id": `${url}#article`,
        headline: page.title,
        author: lux,
        mainEntityOfPage: url,
        ...shared,
      },
      {
        "@type": "Dataset",
        "@id": `${url}#dataset`,
        name: "Every bug report in the Lux accuracy study",
        creator: lux,
        ...shared,
        isPartOf: { "@id": `${url}#article` },
        variableMeasured: ["Result", "Severity", "Wrong detail"],
        distribution: Object.entries(DOWNLOADS).map(([format, file]) => ({
          "@type": "DataDownload",
          name: format,
          encodingFormat: file.type,
          contentUrl: siteOrigin + file.path,
        })),
      },
    ],
  };
}
