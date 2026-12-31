import { useRef, type ReactNode } from "react";
import { useGlide } from "../app/homepage/motion.tsx";
import { Readout } from "./uiarc/animated-counter/animated-counter";
import { Button } from "./arc/button.tsx";

// Keep the selected control independent of the last completed request.
export function AdminTabs<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: readonly (readonly [T, ReactNode])[];
  onChange: (value: T) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  useGlide(box, value);
  return (
    <div className="admin-tabs" ref={box} role="group" aria-label={label}>
      <span aria-hidden="true" className="glide" />
      {options.map(([id, text]) => (
        <Button
          size="sm"
          variant="ghost"
          key={id}
          data-glide={id}
          aria-pressed={value === id}
          onClick={() => onChange(id)}
        >
          {text}
        </Button>
      ))}
    </div>
  );
}

export function AdminValue({ children }: { children: string | number }) {
  const text = String(children);
  const parts = text.split(/(\d[\d,]*(?:\.\d+)?)/);
  return (
    <span className="admin-value">
      {parts.map((part, i) => {
        if (i % 2 === 0) return parts.length === 3 ? null : part;
        const value =
          Number(part.replaceAll(",", "")) *
          (/^ s\b/.test(parts[i + 1] ?? "") ? 1000 : 1);
        return (
          <Readout
            key={i}
            value={value}
            text={parts.length === 3 ? text : part}
          />
        );
      })}
    </span>
  );
}
