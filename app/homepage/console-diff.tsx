"use client";

import { useState, type ReactNode } from "react";
import { diffs } from "./content/fixes.ts";
import type { Fixed } from "./content/types.ts";
import { Counts, DIFF_LOOK } from "./console-parts.tsx";
import { Icon } from "./icons.tsx";

/* The diffs of the draft fixes. They are heavy, so they arrive after the rest of the console. */

type Row = {
  was?: number;
  now?: number;
  sign: " " | "+" | "-";
  text: string;
  gap?: boolean;
};

/** Numbers the lines of a diff in the old file and in the new one. */
function numbered(lines: string[]): Row[] {
  const rows: Row[] = [];
  let was = 1;
  let now = 1;
  let gap = false;
  for (const line of lines) {
    if (line[0] === "@") {
      const at = Number(line.slice(1)) || 1;
      gap = rows.length > 0;
      now += at - was;
      was = at;
      continue;
    }
    const sign = (line[0] ?? " ") as Row["sign"];
    rows.push({
      was: sign === "+" ? undefined : was,
      now: sign === "-" ? undefined : now,
      sign,
      text: line.slice(1),
      gap,
    });
    if (sign !== "+") was += 1;
    if (sign !== "-") now += 1;
    gap = false;
  }
  return rows;
}

const TOKENS =
  /(\/\/.*$|\/\*\*?.*?\*\/)|("(?:[^"\\]|\\.)*"|`[^`]*`?|'[^']*')|\b(import|from|export|const|let|function|async|await|return|if|else|for|of|try|catch|new|type|as|throw|insert|into|values|returning|select|where|order|by|alter|table|add|column|set|not|null|update|create|unique|index|on|conflict|do|or|is)\b|\b(\d+(?:\.\d+)?)\b/g;

/** Just enough weight to read the shape of the code. Color is left to what was added and removed. */
function Code({ text }: { text: string }) {
  const out: ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(TOKENS)) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const look = m[1] ? "opacity-60" : m[3] ? "font-medium text-white" : "";
    out.push(
      <span key={m.index} className={look}>
        {m[0]}
      </span>,
    );
    last = m.index + m[0].length;
  }
  out.push(text.slice(last));
  return out;
}

/** The changed lines of one file, with their numbers. */
export function DiffLines({
  lines,
  plain,
  className,
  line,
}: {
  lines: string[];
  /** No keywords to mark. */
  plain?: boolean;
  className: string;
  line: string;
}) {
  return (
    <pre className={`font-mono leading-[1.6] ${className}`}>
      {numbered(lines).map((r, i) => (
        <code
          key={i}
          className={`grid grid-cols-[2.4em_0.9em_minmax(0,1fr)] gap-x-[0.6em] lg:grid-cols-[2em_2em_0.9em_minmax(0,1fr)] ${line} ${DIFF_LOOK[r.sign]} ${r.gap ? "mt-3" : ""}`}
        >
          <span className="text-right text-[#a4a4a2] max-lg:hidden">
            {r.was}
          </span>
          <span className="text-right text-[#a4a4a2]">
            {r.now}
            <span className="lg:hidden">{r.now ? "" : r.was}</span>
          </span>
          <span>
            {r.sign === "-" ? "−" : r.sign}
            <span className="sr-only">
              {r.sign === "-" ? "removed" : r.sign === "+" ? "added" : ""}
            </span>
          </span>
          <span className="whitespace-pre-wrap break-words">
            {plain || r.sign === "-" ? r.text : <Code text={r.text} />}
          </span>
        </code>
      ))}
    </pre>
  );
}

function FileDiff({
  path,
  lines,
  add,
  del,
  isNew,
}: {
  path: string;
  lines: string[];
  add: number;
  del: number;
  isNew?: boolean;
}) {
  const [open, setOpen] = useState(true);
  // prose has no keywords to color
  const plain = path.endsWith(".mdx") || path.endsWith(".css");
  return (
    <li className="border-t border-white/[0.06] last:border-b">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="sticky top-[4.25rem] z-[1] -mx-4 flex w-[calc(100%+2rem)] cursor-pointer items-center gap-2 bg-card px-4 py-[0.5625rem] text-left transition-colors hover:text-white lg:top-0 lg:-mx-7 lg:w-[calc(100%+3.5rem)] lg:px-7"
      >
        <Icon
          name="open"
          className={`size-4 shrink-0 text-[#858585] transition-transform ${open ? "" : "-rotate-90"}`}
        />
        <span className="min-w-0 break-words font-medium text-[#e6e6e4]">
          <span className="font-normal text-[#858585]">
            {path.slice(0, path.lastIndexOf("/") + 1)}
          </span>
          {path.slice(path.lastIndexOf("/") + 1)}
        </span>
        {isNew && <span className="text-[#858585]">New</span>}
        <span className="ml-auto">
          <Counts add={add} del={del} />
        </span>
      </button>
      {open && (
        <DiffLines
          lines={lines}
          plain={plain}
          className="-mx-4 pb-3 text-[1em] lg:-mx-7"
          line="px-4 lg:px-7"
        />
      )}
    </li>
  );
}

/** Every changed file, in full. The counts come from the finding, the lines from here. */
export function Diffs({ finding: f }: { finding: Fixed }) {
  /** Only small screens fold the code away. */
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="mt-3 flex h-11 w-full cursor-pointer items-center justify-center gap-2 rounded-[0.5rem] border border-white/[0.12] bg-white/[0.04] font-medium text-[#e6e6e4] transition-colors active:bg-white/[0.08] lg:hidden"
      >
        {open ? "Hide the code" : "Show the code"}
        <Icon
          name="open"
          className={`size-4 text-[#9a9a9a] transition-transform ${open ? "rotate-180" : ""}`}
        />
      </button>
      <ul className={`mt-3 ${open ? "" : "max-lg:hidden"}`}>
        {f.fix.files.map((x) => (
          <FileDiff
            key={x.path}
            {...x}
            lines={diffs[f.id]!.find((d) => d.path === x.path)?.lines ?? []}
          />
        ))}
      </ul>
    </>
  );
}
