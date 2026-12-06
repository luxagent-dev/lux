import { useCallback, useRef } from "react";

// Returns the wait before a search request: `ms` while the text is changing,
// and no wait for clicks, filters, pages or refreshes that keep the same text.
export function useTypingDelay(text: string, ms: number) {
  const last = useRef(text);
  return useCallback(() => {
    const delay = text === last.current ? 0 : ms;
    last.current = text;
    return delay;
  }, [text, ms]);
}
