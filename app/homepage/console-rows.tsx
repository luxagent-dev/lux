"use client";

import { useId, type ReactNode } from "react";

/* Titled lists of settings, for the Settings pages and for an agent. */

export const small = "text-[#858585]";
export const line = "border-t border-white/[0.05] first:border-t-0";

export function Block({
  title,
  note,
  action,
  children,
}: {
  title?: string;
  note?: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="mt-7 first:mt-0">
      {title && (
        <div className="mb-2 flex min-h-[2.125rem] items-center justify-between gap-3">
          <h4 className="font-ui font-medium text-[#ededeb]">
            {title}
            {note && (
              <span className="ml-2 font-normal text-[#858585]">{note}</span>
            )}
          </h4>
          {action}
        </div>
      )}
      {children}
    </section>
  );
}

export const List = ({ children }: { children: ReactNode }) => (
  <ul className="border-y border-white/[0.06]">{children}</ul>
);

/** A line of a page: what it is, something about it, and its control. */
export function Row({
  icon,
  name,
  does,
  children,
}: {
  icon?: ReactNode;
  name: ReactNode;
  does?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <li
      className={`flex min-h-[3.25rem] flex-wrap items-center justify-between gap-x-4 gap-y-2 py-[0.625rem] ${line}`}
    >
      <span className="flex min-w-0 items-center gap-3">
        {icon}
        <span className="min-w-0 leading-[1.45]">
          <span className="block font-medium text-[#ededeb]">{name}</span>
          {does && <span className="block text-[#8f8f8d]">{does}</span>}
        </span>
      </span>
      {children && (
        <span className="ml-auto flex items-center gap-3">{children}</span>
      )}
    </li>
  );
}

export function NumberField({
  label,
  value,
  min,
  max,
  step,
  unit,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  unit: string;
  onChange: (v: number) => void;
}) {
  const id = useId();
  const set = (v: number) =>
    Number.isFinite(v) && onChange(Math.min(max, Math.max(min, v)));
  const nudge =
    "flex h-full w-8 cursor-pointer items-center justify-center rounded-[0.4375rem] text-[#a4a4a2] transition-colors hover:text-white disabled:cursor-default disabled:text-[#4a4a4a] focus-visible:-outline-offset-2 max-lg:w-11";
  return (
    <span className="flex items-center gap-2">
      <span className="flex h-[2.125rem] items-center rounded-[0.5rem] border border-white/[0.1] bg-white/[0.03] transition-colors focus-within:border-white/[0.4] max-lg:h-[2.875rem]">
        <button
          type="button"
          aria-label={`Lower ${label}`}
          disabled={value <= min}
          onClick={() => set(value - step)}
          className={nudge}
        >
          −
        </button>
        <input
          id={id}
          type="number"
          inputMode="decimal"
          aria-label={label}
          min={min}
          max={max}
          step={step}
          value={value}
          onChange={(e) => set(e.target.valueAsNumber)}
          className="h-full w-[2.75em] bg-transparent text-center tabular-nums text-ink outline-none [appearance:textfield] max-lg:text-[16px] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
        />
        <button
          type="button"
          aria-label={`Raise ${label}`}
          disabled={value >= max}
          onClick={() => set(value + step)}
          className={nudge}
        >
          +
        </button>
      </span>
      <span className={`w-[4.5em] ${small}`}>{unit}</span>
    </span>
  );
}
