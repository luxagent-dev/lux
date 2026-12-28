import type { ReactNode } from "react";
import { FindingStateMark } from "../../web/finding-state-mark.tsx";
import { SeverityMark } from "../../web/severity-mark.tsx";
import { levelOf } from "./severity-level.ts";
import type { Finding, Fixed, Run, ShotBlock } from "./content/types.ts";
import {
  Counts,
  FixMark,
  fixName,
  Log,
  pending,
  stateOf,
  sum,
  type ConsoleState,
} from "./console-parts.tsx";
import { FindingActions, FixActions } from "./console-decision.tsx";
import { Icon } from "./icons.tsx";

export function Jump({
  children,
  onClick,
  quiet,
}: {
  children: ReactNode;
  onClick: () => void;
  quiet?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`cursor-pointer rounded-[0.25rem] text-left underline decoration-white/25 underline-offset-[0.1875rem] transition-colors hover:decoration-white/80 ${quiet ? "text-[#a4a4a2] hover:text-white" : "font-medium text-[#ededeb]"}`}
    >
      {children}
    </button>
  );
}

/** A screenshot of the page, with the part it is about marked on it. */
export function Shot({
  address,
  phone,
  blocks,
  good,
}: {
  address: string;
  phone?: boolean;
  blocks: ShotBlock[];
  good?: boolean;
}) {
  const ring = good ? "outline-success/70" : "outline-danger/70";
  return (
    <figure className="flex h-full flex-col overflow-hidden rounded-[0.625rem] border border-white/[0.09] bg-[#101010]">
      <figcaption className="border-b border-white/[0.07] px-3 py-[0.4375rem] text-[#858585]">
        {address}
      </figcaption>
      <div
        className={`mx-auto flex w-full grow flex-col justify-center gap-2 px-4 py-5 ${phone ? "max-w-[15.5rem]" : "max-w-[24rem]"}`}
      >
        {blocks.map((b, i) => {
          const mark = b.mark && (
            <span
              className={`shrink-0 whitespace-nowrap rounded-[0.25rem] px-[0.375rem] font-medium leading-[1.375rem] text-[#101010] ${good ? "bg-success" : "bg-danger"}`}
            >
              {b.mark}
            </span>
          );
          const boxed = b.as === "field" || b.as === "button";
          return (
            <div key={i} className="flex items-center gap-[0.625rem]">
              <div
                className={`flex min-w-0 flex-1 items-center justify-between gap-3 ${b.mark ? `outline-1 outline-offset-[0.1875rem] outline-dashed ${ring}` : ""} ${
                  boxed ? "rounded-[0.4375rem] px-3" : "min-h-6"
                } ${b.as === "field" ? "h-9 border border-white/[0.12]" : ""} ${
                  b.as === "button"
                    ? `justify-center bg-[#e9e9e6] font-medium text-[#111] ${b.look === "small" ? "h-7" : "h-11"}`
                    : ""
                } ${b.as === "head" ? "font-medium text-[#f0f0ee]" : ""} ${b.look === "faint" ? "text-[#5f5f5f]" : boxed ? "" : "text-[#c4c4c2]"}`}
              >
                <span>{b.text}</span>
                {b.value && (
                  <span
                    className={`text-right tabular-nums ${b.look === "wrap" ? "w-10" : ""}`}
                  >
                    {b.value}
                  </span>
                )}
              </div>
              {mark}
            </div>
          );
        })}
      </div>
    </figure>
  );
}

/** The lines a bug is in, with the wrong one marked. */
export function Excerpt({ code }: { code: NonNullable<Finding["code"]> }) {
  return (
    <figure className="overflow-hidden rounded-[0.625rem] border border-white/[0.1] bg-card">
      <figcaption className="border-b border-white/[0.05] px-3 py-[0.4375rem] text-[#858585]">
        {code.path}
      </figcaption>
      <pre className="py-2 font-mono text-[max(0.8125rem,12px)] leading-[1.6]">
        {code.lines.map((line, i) => {
          const at = code.from + i;
          const wrong = at === code.marked;
          return (
            <code
              key={at}
              className={`grid grid-cols-[1.75em_minmax(0,1fr)] gap-x-[1em] px-3 ${wrong ? "bg-danger/[0.1] text-[#ededeb]" : "text-[#a4a4a2]"}`}
            >
              <span className="text-right text-[#858585]">{at}</span>
              <span className="whitespace-pre-wrap [overflow-wrap:anywhere]">
                {line}
              </span>
              {wrong && (
                <span className="col-start-2 whitespace-pre-wrap font-ui font-medium text-danger">
                  {code.mark}
                </span>
              )}
            </code>
          );
        })}
      </pre>
    </figure>
  );
}

function Head({ children, note }: { children: ReactNode; note?: ReactNode }) {
  return (
    <h4 className="mb-1 flex items-center justify-between gap-3 font-ui font-medium text-[#ededeb]">
      {children}
      {note && <span className="font-normal text-[#858585]">{note}</span>}
    </h4>
  );
}

const title =
  "font-sans text-[1.625rem] font-[650] leading-[2rem] tracking-[-0.01em] text-ink outline-none";
/** What can be done stays in reach, however long the page is. */
const actions =
  "sticky bottom-0 z-10 -mx-4 mt-6 border-t border-line bg-card px-4 py-[0.6875rem] lg:-mx-7 lg:px-7";

function BeforeAndNow({ shot: s }: { shot: NonNullable<Finding["shot"]> }) {
  return (
    <div className="mt-6 grid gap-x-3 gap-y-5 sm:grid-cols-2">
      {[
        { name: "Before", blocks: s.blocks },
        { name: "After", blocks: s.fixed, good: true },
      ].map(({ name, ...shot }) => (
        <section key={name} className="flex flex-col">
          <Head>{name}</Head>
          <div className="mt-1 grow">
            <Shot address={s.address} phone={s.phone} {...shot} />
          </div>
        </section>
      ))}
    </div>
  );
}

/** A finding, as Lux reports it: what broke, what was seen, how to see it again, and what may fix it. */
export function FindingPane({
  finding: f,
  app,
}: {
  finding: Finding;
  app: ConsoleState;
}) {
  const run = app.runs.find((r) => r.id === f.run) as Run;
  const [expected, happened] = f.versus;
  const later = app.runs.find((r) => r.checks === f.id);
  const checking = app.waiting.includes(f.id);
  const says = checking
    ? "Waiting for deploy. Lux checks the fix after the next production deploy."
    : (f.closed ??
      (run.pr && pending(f.status)
        ? `Lux checks this again on the next commit to pull request ${run.pr}.`
        : undefined));
  return (
    <article className="px-4 pt-5 lg:px-7 lg:pt-4">
      <h3 data-title tabIndex={-1} className={title}>
        {f.title}
      </h3>
      <p className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1 text-[#a8a8a6]">
        <SeverityMark level={levelOf(f.severity)} />
        <span className="inline-flex items-center gap-[0.4375rem]">
          <FindingStateMark state={stateOf(f.status, checking)} />
          {stateOf(f.status, checking).name}
        </span>
        {f.checked && <span>Reproduced by a second agent</span>}
      </p>
      <p className="mt-2 max-w-[44rem] leading-[1.5] text-[#b4b4b2]">
        {f.impact}
      </p>

      <dl className="mt-3 grid grid-cols-2 gap-x-6">
        {[
          {
            name: "Expected",
            value: expected,
            text: f.expected,
            look: "text-[#a9a9a7]",
          },
          {
            name: "Happened",
            value: happened,
            text: f.happened,
            look: "text-danger",
          },
        ].map(({ name, value, text, look }) => (
          <div key={name}>
            <dt className="text-[#858585]">{name}</dt>
            <dd
              className={`serif mt-1 text-[2.25rem] leading-[1.1] sm:text-[3rem] ${look}`}
            >
              {value}
            </dd>
            <dd className="mt-1 leading-[1.45] text-[#a4a4a2]">{text}</dd>
          </div>
        ))}
      </dl>

      {says && (
        <p className="mt-5 flex gap-2 leading-[1.5] text-[#c4c4c2]">
          <Icon
            name={f.closed ? "check" : "recheck"}
            className={`mt-[0.1875rem] size-4 shrink-0 ${f.closed ? "text-success" : "text-[#9a9a9a]"}`}
            stroke={f.closed ? 2.2 : undefined}
          />
          <span>
            {says}{" "}
            {later && (
              <Jump quiet onClick={() => app.go(`runs/${later.id}`)}>
                See the run
              </Jump>
            )}
          </span>
        </p>
      )}

      {f.code && (
        <section className="mt-6">
          <Head>Code</Head>
          <div className="mt-1">
            <Excerpt code={f.code} />
          </div>
        </section>
      )}
      {f.shot && <BeforeAndNow shot={f.shot} />}

      <section className="mt-7">
        <Head>Evidence</Head>
        <div className="mt-2">
          <Log rows={f.log} />
        </div>
        <p className="mt-3 text-[#858585]">
          Found in{" "}
          <Jump quiet onClick={() => app.go(`runs/${run.id}`)}>
            {run.pr ? `the test of pull request ${run.pr}` : `${run.title}`}
          </Jump>
          , {run.when} ago
        </p>
      </section>

      <section className="mt-7">
        <Head>Steps to reproduce</Head>
        <ol className="mt-2 flex list-decimal flex-col gap-[0.375rem] pl-5 leading-[1.5] text-[#c4c4c2] marker:text-[#858585]">
          {f.steps.map((x) => (
            <li key={x}>{x}</li>
          ))}
        </ol>
      </section>

      <section className="mt-7">
        <Head>Suggested fix</Head>
        <p className="max-w-[44rem] leading-[1.5] text-[#b4b4b2]">
          {f.suggestion}
        </p>
      </section>

      <div className={actions}>
        {app.notice && <div className="mb-2 lg:hidden">{app.notice}</div>}
        <FindingActions finding={f} app={app} />
      </div>
    </article>
  );
}

/** A draft fix, as its pull request shows it: the cause, what was checked, every changed line. */
export function FixPane({
  finding: f,
  app,
}: {
  finding: Fixed;
  app: ConsoleState;
}) {
  const { files, checks, state } = f.fix;
  return (
    <article className="px-4 pt-5 lg:px-7 lg:pt-6">
      <h3 data-title tabIndex={-1} className={title}>
        {f.fix.title}
      </h3>
      <p className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1 text-[#a8a8a6]">
        <span className="inline-flex items-center gap-[0.4375rem]">
          <FixMark state={state} />
          {fixName(state)}
        </span>
        <span>
          {app.projects.find((x) => x.name === f.project)?.repo} {f.fix.pr}
        </span>
        <Jump quiet onClick={() => app.go(`findings/${f.id}`)}>
          {f.title}
        </Jump>
      </p>
      <p className="mt-3 max-w-[44rem] leading-[1.5] text-[#b4b4b2]">
        {f.fix.cause}
      </p>

      <section className="mt-7">
        <Head>Checks</Head>
        <ul>
          {checks.map((c) => (
            <li
              key={c.text}
              className="grid grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-x-3 border-t border-white/[0.05] py-[0.5rem]"
            >
              <span className="text-[#dcdcda]">{c.text}</span>
              <span className="text-[#858585]">{c.was}</span>
              <span className="flex min-w-[6rem] items-center justify-end gap-[0.375rem] text-right font-medium text-[#ededeb]">
                {c.now}
                <Icon
                  name="check"
                  className="size-4 shrink-0 text-success"
                  stroke={2.2}
                />
              </span>
            </li>
          ))}
        </ul>
      </section>

      <section className="mt-7">
        <Head note={<Counts {...sum(f)} />}>{files.length} files changed</Head>
        {app.Diffs ? (
          <app.Diffs finding={f} />
        ) : (
          // the place of the button that shows the code on small screens
          <div className="mt-3 h-11 lg:hidden" />
        )}
      </section>

      <div className={actions}>
        {app.notice && <div className="mb-2 lg:hidden">{app.notice}</div>}
        <FixActions finding={f} app={app} />
      </div>
    </article>
  );
}
