"use client";

import { useState } from "react";
import { Icon } from "../icons.tsx";
import { Segmented } from "../segmented.tsx";

const label = "block text-[max(0.875rem,12px)] leading-5 text-[#858585]";
const code =
  "mt-2 block font-mono text-[1rem] leading-8 text-ink [overflow-wrap:anywhere]";
// The part of the line the server read, right or wrong.
const wrongMark =
  "rounded-[0.25rem] bg-danger/[0.1] outline-1 outline-danger/70";
const rightMark =
  "rounded-[0.25rem] bg-success/[0.12] outline-1 outline-success/70";

export type Trace = {
  before: string;
  id: string;
  after: string;
  // The status the line really has.
  status: string;
  try: string[];
};

// The rule the server uses, copied from its code: the first number from 100 to
// 599 anywhere in the line.
const STATUS = /\b[1-5]\d\d\b/;

export function TraceDemo({ trace }: { trace: Trace }) {
  const [id, setId] = useState(trace.id);
  const line = trace.before + id + trace.after;
  const found = STATUS.exec(line)!;
  const right = line.length - trace.status.length;
  const wrong = found.index !== right;
  const start = found.index - trace.before.length;

  return (
    <div className="mt-6 max-w-[44rem]">
      <Segmented
        label="Try an ID"
        value={id}
        options={trace.try.map((value) => [value, value] as const)}
        onChange={setId}
        className="max-sm:w-full"
      />
      <div className="mt-3 overflow-hidden rounded-[1.25rem] border border-line-strong bg-card font-ui">
        <label className="block p-5 sm:p-6">
          <span className={label}>The log line. You can edit the ID.</span>
          <code className={code}>
            <span>{trace.before}</span>
            <span className="relative isolate inline-block rounded-[0.25rem] border-b border-[#858585] focus-within:outline-2 focus-within:outline-offset-4 focus-within:outline-accent">
              <input
                value={id}
                maxLength={12}
                spellCheck={false}
                autoComplete="off"
                autoCapitalize="none"
                aria-label="ID in the log line"
                style={{ width: `${Math.max(id.length, 1)}ch` }}
                className="relative z-10 box-content bg-transparent text-ink outline-none"
                onChange={(event) =>
                  setId(event.target.value.replace(/[^\w.-]/g, ""))
                }
              />
              {wrong && (
                <span
                  className={`pop pointer-events-none absolute inset-y-0 ${wrongMark}`}
                  style={{ left: `${start}ch`, width: `${found[0].length}ch` }}
                />
              )}
            </span>
            <span>{trace.after.slice(0, -trace.status.length)}</span>
            <span className={wrong ? "" : rightMark}>{trace.status}</span>
          </code>
        </label>
        <div className="border-t border-line p-5 sm:p-6">
          <span className={label}>What the server says</span>
          <code className={code}>
            {'"status_code": '}
            <strong
              key={found[0]}
              className={`pop inline-block font-medium ${wrong ? "text-danger" : "text-success"}`}
            >
              {found[0]}
            </strong>
          </code>
          <p
            aria-live="polite"
            className="mt-2 flex items-start gap-2 text-[max(0.9375rem,13px)] leading-6 text-[#c4c4c2]"
          >
            <Icon
              name={wrong ? "close" : "check"}
              className={`mt-1 size-4 shrink-0 ${wrong ? "text-danger" : "text-success"}`}
              stroke={2.2}
            />
            <span>
              {wrong
                ? `Wrong. The status is ${trace.status}. ${found[0]} is part of the ID.`
                : `Right. The status is ${trace.status}.`}
            </span>
          </p>
        </div>
      </div>
    </div>
  );
}
