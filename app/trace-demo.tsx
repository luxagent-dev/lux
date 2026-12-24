"use client";

import { useState } from "react";
import { FilterTabs } from "../web/filter-tabs";
import styles from "./evidence.module.css";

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
    <div className={styles.trace}>
      <FilterTabs
        label="Try an ID"
        variant="pills"
        value={id}
        options={trace.try.map((value) => [value, value] as const)}
        onChange={setId}
      />
      <div className={styles.traceCard}>
        <label className={styles.traceLine}>
          <span className={styles.traceLabel}>
            The log line. You can edit the ID.
          </span>
          <code className={styles.traceCode}>
            <span>{trace.before}</span>
            <span className={styles.traceId}>
              {/* design-system: native input: one word inside a line of code. */}
              <input
                value={id}
                maxLength={12}
                spellCheck={false}
                autoComplete="off"
                autoCapitalize="none"
                aria-label="ID in the log line"
                style={{ width: `${Math.max(id.length, 1)}ch` }}
                onChange={(event) =>
                  setId(event.target.value.replace(/[^\w.-]/g, ""))
                }
              />
              {wrong && (
                <span
                  className={styles.traceFound}
                  style={{ left: `${start}ch`, width: `${found[0].length}ch` }}
                />
              )}
            </span>
            <span>{trace.after.slice(0, -trace.status.length)}</span>
            <span data-found={!wrong || undefined}>{trace.status}</span>
          </code>
        </label>
        <div className={styles.traceAnswer} data-wrong={wrong || undefined}>
          <span className={styles.traceLabel}>What the server says</span>
          <code className={styles.traceCode}>
            {'"status_code": '}
            <strong key={found[0]}>{found[0]}</strong>
          </code>
          <p aria-live="polite">
            {wrong
              ? `Wrong. The status is ${trace.status}. ${found[0]} is part of the ID.`
              : `Right. The status is ${trace.status}.`}
          </p>
        </div>
      </div>
    </div>
  );
}
