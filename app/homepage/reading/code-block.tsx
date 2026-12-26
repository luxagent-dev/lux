"use client";

import { useEffect, useRef, useState, type RefObject } from "react";
import { DIFF_LOOK } from "../console-parts.tsx";
import { Icon } from "../icons.tsx";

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
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2500);
    return () => clearTimeout(timer);
  }, [copied]);

  async function copyCode() {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
    } catch {
      // Copying is blocked, so select the text for the visitor to copy.
      getSelection()?.selectAllChildren(text.current!);
    }
  }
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
        <button
          type="button"
          aria-label={copied ? "Copied" : `Copy ${kind}`}
          onClick={() => void copyCode()}
          className="m-1.5 flex h-9 shrink-0 cursor-pointer items-center gap-1.5 rounded-[0.4375rem] px-2 font-ui text-[max(0.875rem,12px)] font-medium text-[#a4a4a2] transition-colors hover:bg-white/[0.07] hover:text-white max-lg:h-10"
        >
          <Icon
            name={copied ? "check" : "copy"}
            className="size-4"
            stroke={copied ? 2 : 1.5}
          />
          {copied ? "Copied" : "Copy"}
        </button>
      )}
    </div>
  );
}
