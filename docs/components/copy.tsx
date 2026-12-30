"use client";

import { useEffect, useState, type ReactNode } from "react";
import { Icon } from "./icons.tsx";

/** For a page without https, where the browser has no clipboard to write to. */
function copyOldWay(text: string) {
  const field = document.createElement("textarea");
  field.value = text;
  field.style.position = "fixed";
  field.style.opacity = "0";
  document.body.append(field);
  field.select();
  const done = document.execCommand("copy");
  field.remove();
  if (!done) throw new Error("The browser refused to copy.");
}

export async function copyToClipboard(read: () => Promise<string>) {
  // Safari needs the clipboard write to start during the click, before the
  // Markdown request resolves.
  if (navigator.clipboard?.write)
    await navigator.clipboard.write([
      new ClipboardItem({
        "text/plain": read().then(
          (words) => new Blob([words], { type: "text/plain" }),
        ),
      }),
    ]);
  else copyOldWay(await read());
}

/** Copies a text, or the file at an address, and shows a check for a moment. */
export function CopyButton({
  text,
  from,
  label,
  done = "Copied",
  children,
  className,
}: {
  text?: string;
  from?: string;
  label: string;
  done?: string;
  /** Without words the button is only its icon. */
  children?: ReactNode;
  className: string;
}) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  useEffect(() => {
    if (state === "idle") return;
    const timer = setTimeout(() => setState("idle"), 2000);
    return () => clearTimeout(timer);
  }, [state]);

  async function copy() {
    const read = async () => {
      if (!from) return text ?? "";
      const response = await fetch(from);
      if (!response.ok) throw new Error(`${response.status}`);
      return response.text();
    };
    try {
      await copyToClipboard(read);
      setState("copied");
    } catch {
      setState("failed");
    }
  }
  const said =
    state === "copied" ? done : state === "failed" ? "Couldn’t copy" : "";
  return (
    <button
      type="button"
      aria-label={children ? undefined : label}
      title={children ? undefined : said || label}
      onClick={() => void copy()}
      className={className}
    >
      <Icon
        name={
          state === "copied" ? "check" : state === "failed" ? "close" : "copy"
        }
        className={`size-4 ${state === "copied" ? "text-success" : ""}`}
      />
      {children && <span>{said || children}</span>}
      <span role="status" className="sr-only">
        {said}
      </span>
    </button>
  );
}
