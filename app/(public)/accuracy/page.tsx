import { pageMetadata, readPage, section, table } from "../../content";
import styles from "../../evidence.module.css";
import { Prose } from "../../homepage/reading/prose";
import { ReadingPage } from "../../homepage/reading/reading-page";
import { ReportEye } from "../../report-eye";
import { RESULTS, type Report } from "../../reports";

export const metadata = pageMetadata("accuracy");

const READ = [
  "How we checked",
  "What Lux got wrong",
  "What this does not tell you",
];

function reports(markdown: string): Report[] {
  return table(markdown).map((row, index) => {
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

export default function AccuracyPage() {
  const page = readPage("accuracy");
  const all = reports(section(page, "Every report"));
  const apps = [...new Set(all.map(({ app }) => app))].sort();
  return (
    <ReadingPage
      path="accuracy"
      title={page.title}
      lead={<Prose className="[&>p]:mt-0">{page.intro}</Prose>}
    >
      <div className={styles.page}>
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
      </div>
    </ReadingPage>
  );
}
