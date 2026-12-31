import type { ReactNode } from "react";
export type Row = {
  was?: number;
  now?: number;
  sign: " " | "+" | "-";
  text: string;
  gap?: boolean;
};

/** Lines added and removed. Quiet in a list, in color where the code itself is shown. */
export function Counts({
  add,
  del,
  quiet,
}: {
  add: number;
  del: number;
  quiet?: boolean;
}) {
  return (
    <span className="whitespace-nowrap tabular-nums">
      <span className={quiet ? "" : "text-success"}>+{add}</span>
      {del > 0 && <span className={quiet ? "" : "text-danger"}> −{del}</span>}
    </span>
  );
}

/** One line of a diff: removed is red, added is green, and the sign says it too. */
export const DIFF_LOOK = {
  "-": "bg-danger/[0.1] text-[#e3b6b8]",
  "+": "bg-success/[0.12] text-[#c9e6cf]",
  " ": "text-[#8f8f8d]",
};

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

export function DiffLine({
  row: r,
  plain,
  line,
  children,
}: {
  row: Row;
  plain?: boolean;
  line: string;
  children?: ReactNode;
}) {
  return (
    <code
      data-sign={r.sign}
      className={`grid grid-cols-[2.4em_0.9em_minmax(0,1fr)] gap-x-[0.6em] lg:grid-cols-[2em_2em_0.9em_minmax(0,1fr)] ${line} ${DIFF_LOOK[r.sign]} ${r.gap ? "mt-3" : ""}`}
    >
      <span className="text-right text-[#a4a4a2] max-lg:hidden">{r.was}</span>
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
      {children}
      <span className="whitespace-pre-wrap break-words">
        {plain || r.sign === "-" ? r.text : <Code text={r.text} />}
      </span>
    </code>
  );
}
