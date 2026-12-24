import type { ReactNode } from "react";
import type { Finding, LogRow, Run, ShotBlock } from "./content/types.ts";
import {
  caughtBy,
  Counts,
  FixMark,
  Log,
  StatusMark,
  STATUS,
  sum,
  type ConsoleState,
} from "./console-parts.tsx";
import { TagMark } from "./ui.tsx";
import { Decision } from "./console-decision.tsx";
import { KINDS } from "./events.ts";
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

/** A saved view of the page, with what was measured marked on it. */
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

/** The three or four recorded moments that tell the story. */
function moments(f: Finding): LogRow[] {
  const at = f.log.findIndex((r) => r.bad);
  const before = f.log.slice(0, at).findLast((r) => r.kind === "click");
  const thought = f.log.find((r) => r.kind === "thought" && !r.bad);
  const again = before ? undefined : f.log.slice(at + 1).find((r) => r.bad);
  return f.log.filter(
    (r) => r === before || r === f.log[at] || r === thought || r === again,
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

function Checked({ title, rows }: { title: string; rows: string[] }) {
  if (!rows.length) return null;
  return (
    <div className="flex gap-4 border-t border-white/[0.05] py-[0.5rem]">
      <h5 className="w-[7em] shrink-0 font-ui text-[#858585]">{title}</h5>
      <ul className="flex flex-wrap gap-x-5 gap-y-1">
        {rows.map((r) => (
          <li key={r} className="flex items-center gap-2 text-[#c4c4c2]">
            <Icon
              name="check"
              className="size-4 shrink-0 text-success"
              stroke={2.2}
            />
            {r}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** A finding with its whole fix, the same in the inbox and in Fixes: what broke, the proof, every changed line, what was checked. */
export function FindingPane({
  finding: f,
  app,
}: {
  finding: Finding;
  app: ConsoleState;
}) {
  const run = app.runs.find((r) => r.id === f.run) as Run;
  const [expected, happened] = f.versus;
  const { files, checks, also } = f.fix;
  const line =
    "grid grid-cols-[2.4em_1.2em_minmax(0,1fr)] items-baseline gap-x-[0.75em] border-t border-white/[0.05] py-[0.375rem]";
  return (
    <article className="px-4 pt-5 lg:px-7 lg:pt-4">
      <h3
        data-title
        tabIndex={-1}
        className="font-sans text-[1.625rem] font-[650] leading-[2rem] tracking-[-0.01em] text-ink outline-none"
      >
        {f.title}
      </h3>
      <p className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1 text-[#a8a8a6]">
        <TagMark tag={f.tag} />
        <span className="inline-flex items-center gap-[0.4375rem]">
          <StatusMark status={f.status} />
          {STATUS[f.status]}
        </span>
        <span>{f.severity} severity</span>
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

      <section className="mt-4">
        <Head>Evidence</Head>
        <ol>
          {moments(f).map((r, i) => (
            <li key={i} className={line}>
              <span className="tabular-nums text-[#858585]">{r.time}</span>
              <Icon
                name={KINDS[r.kind].icon}
                className={`size-[1.15em] self-center ${r.bad ? "text-danger" : "text-[#9a9a9a]"}`}
              />
              <span
                className={
                  r.bad ? "font-medium text-[#f0f0ee]" : "text-[#bcbcba]"
                }
              >
                {r.text}
              </span>
            </li>
          ))}
          <li className={line}>
            <span aria-hidden="true" />
            <Icon
              name="terminal"
              className="size-[1.15em] self-center text-[#9a9a9a]"
            />
            <span className="flex flex-wrap justify-between gap-x-4">
              <code className="min-w-0 break-words font-mono text-[1em] text-[#f0f0ee]">
                {f.code}
              </code>
              <span className="text-[#858585]">
                {f.file}, line {f.line}
              </span>
            </span>
          </li>
        </ol>
        <p className="mt-2 leading-[1.5] text-[#a4a4a2]">
          <span className="text-[#858585]">Why the tests missed it: </span>
          {f.missed}
        </p>
      </section>

      <section className="mt-6">
        <Head
          note={
            <span className="flex items-center gap-2">
              <FixMark status={f.status} />
              {f.fix.pr}
            </span>
          }
        >
          {f.fix.title}
        </Head>
        <p className="max-w-[44rem] leading-[1.5] text-[#b4b4b2]">
          {f.fix.cause}
        </p>
        <p className="mt-3 flex justify-between gap-3 text-[#858585]">
          {files.length} {files.length === 1 ? "file" : "files"} changed
          <Counts {...sum(f)} />
        </p>
        {app.Diffs && <app.Diffs finding={f} />}
      </section>

      <section className="mt-7">
        <Head note={`${checks.length} of ${checks.length} steps pass`}>
          Checked with the fix
        </Head>
        <ul>
          {checks.map((c) => (
            <li
              key={c.text}
              className="grid grid-cols-[1rem_minmax(0,1fr)_auto_auto] items-center gap-x-3 border-t border-white/[0.05] py-[0.5rem]"
            >
              <Icon
                name={KINDS[c.kind].icon}
                className="size-4 text-[#9a9a9a]"
              />
              <span className="text-[#dcdcda]">{c.text}</span>
              <span className="text-[#858585]">
                {c.was === c.now ? "" : c.was}
              </span>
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
        <Checked title="Flows" rows={also.flows} />
        <Checked title="UI checks" rows={also.rules} />
        <Checked title="Tests" rows={[also.tests]} />
      </section>

      <div className="mt-7 grid gap-x-3 gap-y-5 sm:grid-cols-2">
        {[
          { title: "Before", blocks: f.shot.blocks },
          { title: "After", blocks: f.shot.fixed, good: true },
        ].map(({ title, ...shot }) => (
          <section key={title} className="flex flex-col">
            <Head>{title}</Head>
            <div className="mt-1 grow">
              <Shot address={f.shot.address} phone={f.shot.phone} {...shot} />
            </div>
          </section>
        ))}
      </div>
      <section className="mt-7">
        <Head>Steps to reproduce</Head>
        <ol className="mt-2 flex list-decimal flex-col gap-[0.375rem] pl-5 leading-[1.5] text-[#c4c4c2] marker:text-[#858585]">
          {f.steps.map((s) => (
            <li key={s}>{s}</li>
          ))}
        </ol>
        <p className="mt-3 flex gap-2 leading-[1.5] text-[#c4c4c2]">
          <Icon
            name="check"
            className="mt-[0.125rem] size-4 shrink-0 text-success"
            stroke={2.2}
          />
          {f.confirmed}
        </p>
      </section>
      <section className="mt-7">
        <Head>Recorded steps</Head>
        <div className="mt-2">
          <Log rows={f.log} />
        </div>
        <p className="mt-4 text-[#858585]">
          Caught by: {caughtBy(f)}, in{" "}
          <Jump quiet onClick={() => app.go(`runs/${run.id}`)}>
            run {run.pr}
          </Jump>
          , {run.when} ago
        </p>
      </section>

      {/* the decision stays in reach, however long the fix is */}
      <div className="sticky bottom-0 z-10 -mx-4 mt-6 border-t border-line bg-card px-4 py-[0.6875rem] lg:-mx-7 lg:px-7">
        {app.notice && <div className="mb-2 lg:hidden">{app.notice}</div>}
        <Decision finding={f} app={app} />
      </div>
    </article>
  );
}
