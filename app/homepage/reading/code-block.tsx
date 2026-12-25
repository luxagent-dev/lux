"use client";

import { useEffect, useRef, useState, type RefObject } from "react";
import styles from "./evidence.module.css";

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
  const tone = (line: string) =>
    wrong && line.includes(wrong)
      ? "wrong"
      : right && line.includes(right)
        ? "right"
        : undefined;

  return (
    <div className={styles.code} data-copy={copy || undefined}>
      {kind === "prompt" ? (
        <p ref={text as RefObject<HTMLParagraphElement | null>}>{code}</p>
      ) : (
        <pre tabIndex={0}>
          <code ref={text}>
            {wrong || right
              ? code.split("\n").map((line, index) => (
                  <span key={index} data-tone={tone(line)}>
                    {line}
                    {"\n"}
                  </span>
                ))
              : code}
          </code>
        </pre>
      )}
      {copy && (
        // design-system: native button: sits on the code, outside the app theme.
        <button
          type="button"
          aria-label={copied ? "Copied" : `Copy ${kind}`}
          onClick={() => void copyCode()}
        >
          {copied ? "Copied" : "Copy"}
        </button>
      )}
    </div>
  );
}
