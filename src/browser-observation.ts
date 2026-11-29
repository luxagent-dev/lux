import type { Observation } from "./domain.ts";

export interface ControlTable {
  columns: string[];
  rows: unknown[][];
}

// Presentation only: the stored observation keeps the original control objects.
// Column names occur once; every recorded value (including false and "") stays.
export function compactBrowserEvidence<T extends { observation: Observation }>(
  evidence: T,
): Omit<T, "observation"> & {
  observation: Observation & { controls?: ControlTable };
} {
  const controls = evidence.observation.controls;
  if (!Array.isArray(controls))
    return { ...evidence, observation: { ...evidence.observation } };
  const columns = [
    ...new Set(controls.flatMap((control) => Object.keys(control))),
  ];
  return {
    ...evidence,
    observation: {
      ...evidence.observation,
      controls: {
        columns,
        rows: controls.map((control) =>
          columns.map((column) => control[column] ?? null),
        ),
      },
    },
  };
}

export function shellToolText(result: {
  content?: { type: string; text?: string }[];
  isError?: boolean;
}) {
  if (!result.content) return JSON.stringify(result);
  const text = result.content
    .filter((part) => part.type === "text")
    .map((part) => part.text || "")
    .join("\n");
  return result.isError ? `Error: ${text}` : text;
}
