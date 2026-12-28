"use client";

import { useEffect, useState } from "react";

const KEY = "lux-docs-theme";
const THEMES = ["dark", "light", "system"] as const;
type Theme = (typeof THEMES)[number];
const LABELS = { dark: "Dark", light: "Light", system: "System" };

/** Runs before the first paint, so a light page never starts dark. */
export const themeScript = `(()=>{const m=matchMedia("(prefers-color-scheme: light)"),r=document.documentElement;const set=()=>{let t="dark";try{t=localStorage.getItem("${KEY}")||t}catch{}r.dataset.mode=t==="light"||(t==="system"&&m.matches)?"light":"dark"};set();m.addEventListener("change",set);addEventListener("lux-theme",set);addEventListener("storage",set)})()`;

/** Dark first, like the homepage. */
export function ThemeChoice() {
  const [theme, setTheme] = useState<Theme>("dark");
  useEffect(() => {
    const read = () => {
      try {
        const saved = localStorage.getItem(KEY);
        setTheme(THEMES.find((name) => name === saved) ?? "dark");
      } catch {
        // Storage is blocked, so the page stays dark.
      }
    };
    read();
    addEventListener("lux-theme", read);
    return () => removeEventListener("lux-theme", read);
  }, []);
  return (
    <fieldset className="flex rounded-[0.625rem] border border-edge p-[0.1875rem] font-ui text-[max(0.8125rem,12px)] font-medium">
      <legend className="sr-only">Theme</legend>
      {THEMES.map((name) => (
        <button
          key={name}
          type="button"
          aria-pressed={theme === name}
          onClick={() => {
            try {
              localStorage.setItem(KEY, name);
            } catch {
              // The choice then lasts until the page closes.
            }
            dispatchEvent(new Event("lux-theme"));
          }}
          className="h-10 flex-1 cursor-pointer rounded-[0.4375rem] text-sub transition-colors duration-200 hover:text-ink aria-pressed:bg-active aria-pressed:text-ink lg:h-7"
        >
          {LABELS[name]}
        </button>
      ))}
    </fieldset>
  );
}
