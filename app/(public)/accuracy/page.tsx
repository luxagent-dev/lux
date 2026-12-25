import {
  DOWNLOADS,
  readReports,
  studyDates,
  studyStructuredData,
} from "../../accuracy-data";
import { pageMetadata, readPage, section } from "../../content";
import styles from "../../evidence.module.css";
import { Prose } from "../../prose";
import { ReportEye } from "../../report-eye";
import { RESULTS } from "../../reports";
import { SitePage } from "../../site-frame";

export const metadata = pageMetadata("accuracy");

const READ = [
  "How we checked",
  "What Lux got wrong",
  "What this does not tell you",
  "Cite or check this study",
];

// "2026-12-24" as "December 24, 2026", in the same words on every server.
const longDay = (day: string) =>
  new Date(`${day}T00:00:00Z`).toLocaleDateString("en-US", {
    dateStyle: "long",
    timeZone: "UTC",
  });

const structuredData = JSON.stringify(studyStructuredData()).replaceAll(
  "<",
  "\\u003c",
);

export default function AccuracyPage() {
  const page = readPage("accuracy");
  const all = readReports(page);
  const { published, updated } = studyDates(page);
  const apps = [...new Set(all.map(({ app }) => app))].sort();
  return (
    <SitePage>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: structuredData }}
      />
      <main className={styles.page}>
        <header className={`${styles.head} ${styles.centered}`}>
          <h1>{page.title}</h1>
          <Prose className={styles.lead}>{page.intro}</Prose>
          <p className={styles.byline}>
            <span>By Lux</span>
            <span>
              Published <time dateTime={published}>{longDay(published)}</time>
            </span>
            <span>
              Updated <time dateTime={updated}>{longDay(updated)}</time>
            </span>
            <span>
              Download{" "}
              <a className={styles.textLink} href={DOWNLOADS.CSV.path}>
                CSV
              </a>{" "}
              or{" "}
              <a className={styles.textLink} href={DOWNLOADS.JSON.path}>
                JSON
              </a>
            </span>
          </p>
        </header>
        <ReportEye reports={all} />
        <div className={styles.narrow}>
          <Prose>
            {READ.map((title) => `## ${title}\n\n${section(page, title)}`).join(
              "\n\n",
            )}
          </Prose>
          <section className={styles.reports}>
            <h2>Every report</h2>
            {apps.map((app) => (
              <div key={app}>
                <h3>{app}</h3>
                <ul>
                  {all
                    .filter((report) => report.app === app)
                    .map((report) => (
                      <li key={report.id} data-result={report.result}>
                        <span>{report.title}</span>
                        <span>{RESULTS[report.result]}</span>
                      </li>
                    ))}
                </ul>
              </div>
            ))}
          </section>
        </div>
      </main>
    </SitePage>
  );
}
