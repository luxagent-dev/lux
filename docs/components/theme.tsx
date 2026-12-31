"use client";

import { useEffect, useState } from "react";
import { Icon } from "./icons.tsx";

const KEY = "lux-docs-theme";
const THEMES = [
  { name: "dark", label: "Dark", icon: "moon" },
  { name: "light", label: "Light", icon: "sun" },
  { name: "system", label: "System", icon: "computer" },
] as const;
type Theme = (typeof THEMES)[number]["name"];

/** Runs before the first paint, so a light page never starts dark. */
export const themeScript = `(()=>{const m=matchMedia("(prefers-color-scheme: light)"),r=document.documentElement;const set=()=>{let t="dark";try{t=localStorage.getItem("${KEY}")||t}catch{}r.dataset.mode=t==="light"||(t==="system"&&m.matches)?"light":"dark"};set();m.addEventListener("change",set);addEventListener("lux-theme",set);addEventListener("storage",set)})()`;

/** Dark first, like the homepage. */
export function ThemeChoice() {
  const [theme, setTheme] = useState<Theme>("dark");
  useEffect(() => {
    const read = () => {
      try {
        const saved = localStorage.getItem(KEY);
        setTheme(THEMES.find(({ name }) => name === saved)?.name ?? "dark");
      } catch {
        // Storage is blocked, so the page stays dark.
      }
    };
    read();
    addEventListener("lux-theme", read);
    addEventListener("storage", read);
    return () => {
      removeEventListener("lux-theme", read);
      removeEventListener("storage", read);
    };
  }, []);
  return (
    <fieldset className="flex gap-0.5 text-[0.8125rem]">
      <legend className="sr-only">Theme</legend>
      {THEMES.map(({ name, label, icon }) => (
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
          className="flex h-8 flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-[0.5rem] text-sub transition-[color,background-color,scale] duration-150 hover:text-ink active:scale-[0.97] aria-pressed:bg-active aria-pressed:text-ink max-lg:h-11"
        >
          <Icon name={icon} className="size-3.5" />
          {label}
        </button>
      ))}
    </fieldset>
  );
}
