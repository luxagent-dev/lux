import {
  DOWNLOADS,
  readReports,
  REPORTS,
  resultsDates,
  resultsPage,
  resultsStructuredData,
} from "../../results-data.ts";
import { section, slug, split } from "../../content.ts";
import { hero } from "../content/site.ts";
import { PillButton } from "../ui.tsx";
import { HEADING, LINK, Prose, TEXT } from "../reading/prose.tsx";
import { ReadingPage } from "../reading/reading-page.tsx";
import { BugReplay, type Frame } from "./bug-replay.tsx";
import { ReportList } from "./report-list.tsx";

const BUGS = "Six real bugs";
const NUMBERS = "How often Lux was right";

// Each step is a line of text, then its picture. The picture's title says where
// the pointer goes next and what to look at, in percentages of the picture.
function frames(markdown: string): Frame[] {
  const steps = [
    ...markdown.matchAll(/^\d+\. (.+)\n\n +!\[(.+)\]\((\S+)(?: "(.+)")?\)$/gm),
  ];
  if (!steps.length) throw new Error("A replay is missing its steps.");
  return steps.map(([, text, alt, image, places = ""]) => {
    const place = (name: string) =>
      new RegExp(`${name} ([\\d. ]+)`)
        .exec(places)?.[1]!
        .trim()
        .split(" ")
        .map(Number);
    return {
      text: text!,
      alt: alt!,
      image: image!,
      pointer: place("pointer") as Frame["pointer"],
      mark: place("mark") as Frame["mark"],
    };
  });
}

function Bug({ title: name, body }: { title: string; body: string }) {
  const [app, title] = name.split(": ") as [string, string];
  const [intro, parts] = split(body, "#### ");
  const part = (wanted: string) => {
    const found = parts.find((item) => item.title === wanted);
    if (!found) throw new Error(`${app} needs a "${wanted}" part.`);
    return found.body;
  };
  return (
    <section id={slug(app)} aria-label={app} className="scroll-mt-28">
      <BugReplay
        name={app}
        before={frames(part("The bug"))}
        after={frames(part("After the fix"))}
        intro={
          <>
            <p className="text-[max(0.9375rem,13px)] leading-5 text-[#949494]">
              {app}
            </p>
            <h3 className="mt-1 text-[1.25rem] font-[650] leading-7 text-ink">
              {title}
            </h3>
            <p className="mt-2 max-w-[40rem] text-[1.0625rem] leading-7 text-[#c4c4c2]">
              {intro}
            </p>
          </>
        }
      >
        <dl className="grid gap-x-10 gap-y-5 border-t border-line p-5 text-[1.0625rem] leading-7 text-[#c4c4c2] sm:p-8 md:grid-cols-3">
          {["Expected", "What Lux saw", "The fix"].map((wanted) => (
            <div key={wanted}>
              <dt className="font-[650] text-ink">{wanted}</dt>
              <dd>
                <Prose className="[&>p]:mt-0">{part(wanted)}</Prose>
              </dd>
            </div>
          ))}
        </dl>
      </BugReplay>
    </section>
  );
}

/** The three counts, each with what it means. */
function Numbers({ body }: { body: string }) {
  const counts = [...body.matchAll(/^- \*\*(\d+) (\w+)\.\*\* (.+)$/gm)];
  if (counts.length !== 3) throw new Error("The results need three counts.");
  const [before, after] = body.split(/\n\n(?:- .+\n?)+\n/) as [string, string];
  return (
    <>
      <Prose>{`## ${NUMBERS}\n\n${before}`}</Prose>
      <dl className="mt-6 grid rounded-[1.25rem] border border-line-strong bg-card md:grid-cols-3">
        {counts.map(([, count, name, meaning]) => (
          <div
            key={name}
            className="border-t border-line p-6 first:border-t-0 sm:p-8 md:border-l md:border-t-0 md:first:border-l-0"
          >
            <dt className="flex items-baseline gap-3 text-[1.125rem] font-[650] text-ink">
              <span className="serif text-[3rem] font-normal leading-none lg:text-[3.5rem]">
                {count}
              </span>{" "}
              {name}
            </dt>
            <dd className="mt-4 text-[1.0625rem] leading-7 text-[#c4c4c2]">
              {meaning}
            </dd>
          </div>
        ))}
      </dl>
      <Prose>{after}</Prose>
    </>
  );
}

// "2026-12-24" as "December 24, 2026", in the same words on every server.
const longDay = (day: string) =>
  new Date(`${day}T00:00:00Z`).toLocaleDateString("en-US", {
    dateStyle: "long",
    timeZone: "UTC",
  });

export function ResultsPage() {
  const page = resultsPage();
  const [lead, bugs] = split(section(page, BUGS), "### ");
  const { published, updated } = resultsDates();
  // The most serious first, then the ones that were real.
  const order = ["Medium Real", "Medium Arguable", "Low Real", "Low Arguable"];
  const rank = ({ severity, result }: { severity: string; result: string }) =>
    order.indexOf(`${severity} ${result}`);
  const reports = readReports().sort((a, b) => rank(a) - rank(b));
  return (
    <ReadingPage
      path="results"
      title={page.title}
      lead={<Prose className="[&>p]:mt-0">{page.intro}</Prose>}
    >
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{
          __html: JSON.stringify(resultsStructuredData()).replaceAll(
            "<",
            "\\u003c",
          ),
        }}
      />
      <Prose>{`## ${BUGS}\n\n${lead}`}</Prose>
      <div className="mt-6 flex flex-col gap-4 lg:gap-6">
        {bugs.map((bug) => (
          <Bug key={bug.title} {...bug} />
        ))}
      </div>
      <Numbers body={section(page, NUMBERS)} />
      <h2 className={HEADING}>{REPORTS}</h2>
      <ReportList reports={reports} />
      {page.sections
        .filter(({ title }) => ![BUGS, NUMBERS, REPORTS].includes(title))
        .map(({ title, body }) => (
          <Prose key={title}>{`## ${title}\n\n${body}`}</Prose>
        ))}
      <p className={`mt-4 ${TEXT}`}>
        Published <time dateTime={published}>{longDay(published)}</time>,
        updated <time dateTime={updated}>{longDay(updated)}</time>. Download
        every report as{" "}
        <a className={LINK} href={DOWNLOADS.CSV.path}>
          CSV
        </a>{" "}
        or{" "}
        <a className={LINK} href={DOWNLOADS.JSON.path}>
          JSON
        </a>
        .
      </p>
      <PillButton
        href={hero.cta.href}
        chevron
        className="mt-14 w-full sm:w-[15rem] lg:mt-16"
      >
        {hero.cta.label}
      </PillButton>
    </ReadingPage>
  );
}
