"use client";

import { useState, type ReactNode } from "react";
import { Segmented } from "../segmented.tsx";

// Shows one of several versions of the same instructions.
export function Choice({
  label,
  options,
}: {
  label: string;
  options: { title: string; body: ReactNode }[];
}) {
  const [chosen, setChosen] = useState(options[0]!.title);
  return (
    <div className="mt-5">
      <Segmented
        label={label}
        value={chosen}
        options={options.map(({ title }) => [title, title] as const)}
        onChange={setChosen}
      />
      {options.map(({ title, body }) => (
        <div key={title} hidden={title !== chosen}>
          {body}
        </div>
      ))}
    </div>
  );
}
