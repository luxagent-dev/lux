"use client";
import { CopyButton } from "../../../web/uiarc/copy-button/copy-button";

import { useRef, type RefObject } from "react";
import { DIFF_LOOK } from "../console-parts.tsx";

// Prompts and commands have a copy button. Examples are there to read, and can
// mark the lines that contain `wrong` or `right`.
export function CodeBlock({
  code,
  kind,
  wrong,
  right,
}: {
  code: string;
  kind: "prompt" | "command" | "example";
  wrong?: string;
  right?: string;
}) {
  const text = useRef<HTMLElement>(null);
  const copy = kind !== "example";
  const look = (line: string) =>
    wrong && line.includes(wrong)
      ? DIFF_LOOK["-"]
      : right && line.includes(right)
        ? DIFF_LOOK["+"]
        : "";

  return (
    <div className="mt-4 flex items-start overflow-hidden rounded-[0.625rem] border border-white/[0.1] bg-card">
      {kind === "prompt" ? (
        <p
          ref={text as RefObject<HTMLParagraphElement | null>}
          className="min-w-0 flex-1 py-3 pl-4 font-ui text-[max(0.9375rem,13px)] leading-6 text-ink"
        >
          {code}
        </p>
      ) : (
        <pre
          tabIndex={0}
          className="min-w-0 flex-1 overflow-x-auto py-3 font-mono max-sm:whitespace-pre-wrap max-sm:[overflow-wrap:anywhere] text-[max(0.875rem,12px)] leading-6 text-ink focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
        >
          <code ref={text} className="block min-w-full sm:w-fit">
            {code.split("\n").map((line, index) => (
              <span key={index} className={`block px-4 ${look(line)}`}>
                {line}
                {"\n"}
              </span>
            ))}
          </code>
        </pre>
      )}
      {copy && (
        <CopyButton
          value={code}
          iconOnly
          variant="plain"
          className="public-copy"
          onFailure={() => {
            if (text.current) getSelection()?.selectAllChildren(text.current);
          }}
          label={`Copy ${kind}`}
        />
      )}
    </div>
  );
}
