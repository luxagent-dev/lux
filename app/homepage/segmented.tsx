"use client";

import { useRef, type ReactNode } from "react";
import { useGlide } from "./motion.tsx";

/** One of a few choices, side by side. The chosen one slides into place, as in the replay. */
export function Segmented<T extends string>({
  label,
  value,
  options,
  onChange,
  className = "",
}: {
  label: string;
  value: T;
  options: readonly (readonly [T, ReactNode])[];
  onChange: (value: T) => void;
  className?: string;
}) {
  const box = useRef<HTMLDivElement>(null);
  useGlide(box, value);
  return (
    <div
      ref={box}
      role="group"
      aria-label={label}
      className={`relative flex h-11 w-fit max-w-full items-center rounded-[0.625rem] border border-line-strong bg-[#111] px-[0.1875rem] font-ui text-[max(0.9375rem,13px)] font-medium ${className}`}
    >
      <span
        className="glide rounded-[0.4375rem] bg-[#262626]"
        aria-hidden="true"
      />
      {options.map(([option, text]) => (
        <button
          key={option}
          type="button"
          data-glide={option}
          aria-pressed={value === option}
          onClick={() => onChange(option)}
          className={`relative flex h-9 cursor-pointer items-center justify-center whitespace-nowrap rounded-[0.4375rem] px-3 transition-colors active:text-white/70 max-sm:flex-1 sm:px-4 ${value === option ? "text-ink" : "text-[#a4a4a2] hover:text-white"}`}
        >
          {text}
        </button>
      ))}
    </div>
  );
}
