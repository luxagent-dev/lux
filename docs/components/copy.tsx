"use client";

import { useEffect, useState, type ReactNode } from "react";
import { Icon } from "./icons.tsx";

/** Copies a text, or the file at an address. */
export function CopyButton({
  text,
  from,
  label,
  children,
  className,
}: {
  text?: string;
  from?: string;
  label: string;
  children: ReactNode;
  className: string;
}) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  useEffect(() => {
    if (state === "idle") return;
    const timer = setTimeout(() => setState("idle"), 2500);
    return () => clearTimeout(timer);
  }, [state]);

  async function copy() {
    try {
      // Safari only allows a copy that starts in the click, so the clipboard
      // gets the promise and not the text.
      const file = from
        ? fetch(from).then(async (response) => {
            if (!response.ok) throw new Error(`${response.status}`);
            return new Blob([await response.text()], { type: "text/plain" });
          })
        : new Blob([text ?? ""], { type: "text/plain" });
      await navigator.clipboard.write([
        new ClipboardItem({ "text/plain": file }),
      ]);
      setState("copied");
    } catch {
      setState("failed");
    }
  }
  return (
    <button
      type="button"
      aria-label={state === "idle" ? label : undefined}
      onClick={() => void copy()}
      className={className}
    >
      <Icon name={state === "copied" ? "check" : "copy"} className="size-4" />
      <span aria-live="polite">
        {state === "copied"
          ? "Copied"
          : state === "failed"
            ? "Couldn’t copy"
            : children}
      </span>
    </button>
  );
}
