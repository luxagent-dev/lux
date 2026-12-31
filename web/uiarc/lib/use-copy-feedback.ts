"use client";

import { useCallback, useEffect, useRef, useState } from "react";

export type CopyFeedbackState = "idle" | "copied" | "error";

/** A refusal must reach the caller so the visitor can select the text.
 * Use the legacy path only in browsers without the Clipboard API. */
export async function writeClipboard(text: string): Promise<void> {
  if (navigator.clipboard?.writeText)
    return navigator.clipboard.writeText(text);
  const active = document.activeElement as HTMLElement | null;
  const selection = document.getSelection();
  const ranges = selection
    ? Array.from({ length: selection.rangeCount }, (_, index) =>
        selection.getRangeAt(index),
      )
    : [];
  const area = document.createElement("textarea");
  area.value = text;
  // Off screen but rendered (iOS will not select inside an invisible or pointer-less node), at the current scroll
  // position so nothing jumps, and 16px so iOS never zooms.
  area.style.cssText = `position:absolute;left:-9999px;top:${window.scrollY || document.documentElement.scrollTop}px;width:1px;height:1px;font-size:16px;border:0;padding:0;margin:0;`;
  document.body.appendChild(area);
  // iOS Safari ignores select() on a textarea, so it gets a range selection over an editable node instead; while the
  // node is editable only for this instant, the keyboard never opens. Other browsers take select() as usual.
  area.contentEditable = "true";
  area.readOnly = false;
  const range = document.createRange();
  range.selectNodeContents(area);
  selection?.removeAllRanges();
  selection?.addRange(range);
  area.select();
  area.setSelectionRange(0, text.length);
  area.contentEditable = "false";
  area.readOnly = true;
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  }
  area.remove();
  if (selection) {
    selection.removeAllRanges();
    ranges.forEach((range) => selection.addRange(range));
  }
  active?.focus?.({ preventScroll: true });
  if (!ok) throw new Error("Copy failed");
}

/** Shared clipboard state for actions that render their own button or menu. */
export function useCopyFeedback(duration = 1900) {
  const [state, setState] = useState<CopyFeedbackState>("idle");
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const timeout = useRef<ReturnType<typeof setTimeout> | null>(null);

  const reset = useCallback(() => {
    if (timeout.current) clearTimeout(timeout.current);
    timeout.current = null;
    setState("idle");
    setActiveKey(null);
  }, []);

  useEffect(
    () => () => {
      if (timeout.current) clearTimeout(timeout.current);
    },
    [],
  );

  const copy = useCallback(
    async (value: string, key = "default") => {
      if (timeout.current) clearTimeout(timeout.current);
      setActiveKey(key);
      try {
        await writeClipboard(value);
        setState("copied");
        timeout.current = setTimeout(reset, duration);
        return true;
      } catch {
        setState("error");
        timeout.current = setTimeout(reset, duration);
        return false;
      }
    },
    [duration, reset],
  );

  return { state, activeKey, copy, reset };
}
