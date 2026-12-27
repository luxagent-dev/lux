import { readPage, section, table } from "./content.ts";
import { siteOrigin } from "./site-origin.ts";

// The results page, its downloads, and its structured data all read the reports
// from the one table in content/results.md, so they can't disagree.
export type Report = {
  anchor: string;
  title: string;
  app: string;
  severity: "Medium" | "Low";
  result: "Real" | "Arguable" | "Wrong";
  saw: string;
  why: string;
  /** A detail the report got wrong, if any. */
  wrongDetail: string;
  /** The address of this bug's replay, if it has one. */
  replay: string;
};

export const REPORTS = "All 86 reports";
export const DOWNLOADS = {
  CSV: { path: "/results.csv", type: "text/csv" },
  JSON: { path: "/results.json", type: "application/json" },
} as const;

export const resultsPage = () => readPage("results");

export function readReports(): Report[] {
  return table(section(resultsPage(), REPORTS)).map((row, index) => {
    const { Result: result, Severity: severity } = row;
    if (
      !["Real", "Arguable", "Wrong"].includes(result!) ||
      !["Medium", "Low"].includes(severity!)
    )
      throw new Error(`Report ${index + 1} has an unknown result or severity.`);
    return {
      // Accuracy numbered its reports in table order, before sorting.
      anchor: `report-${index}`,
      title: row.Report!,
      app: row.App!,
      severity: severity as Report["severity"],
      result: result as Report["result"],
      saw: row["What the replay showed"]!,
      why: row.Why!,
      wrongDetail: row["Wrong detail"]!,
      replay: /\((.+)\)/.exec(row.Replay!)?.[1] ?? "",
    };
  });
}

// What a download holds for each report.
export const downloadRows = () =>
  readReports().map((report) => ({
    report: report.title,
    app: report.app,
    severity: report.severity.toLowerCase(),
    result: report.result.toLowerCase(),
    replay_showed: report.saw,
    why: report.why,
    wrong_detail: report.wrongDetail,
    replay_url: report.replay && siteOrigin + report.replay,
  }));

/** The days the results were published and last changed, as YYYY-MM-DD. */
export function resultsDates() {
  const { published, updated } = resultsPage().data;
  for (const day of [published, updated])
    if (typeof day !== "string" || !/^\d{4}-\d\d-\d\d$/.test(day))
      throw new Error("content/results.md needs published and updated days.");
  return { published: published as string, updated: updated as string };
}

export function resultsStructuredData() {
  const { title, description } = resultsPage();
  const { published, updated } = resultsDates();
  const url = `${siteOrigin}/results`;
  const lux = {
    "@type": "Organization",
    "@id": `${siteOrigin}/#organization`,
    name: "Lux",
    url: `${siteOrigin}/`,
  };
  const shared = {
    description,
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
        headline: title,
        author: lux,
        mainEntityOfPage: url,
        ...shared,
      },
      {
        "@type": "Dataset",
        "@id": `${url}#dataset`,
        name: "Every bug report on the Lux results page",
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
