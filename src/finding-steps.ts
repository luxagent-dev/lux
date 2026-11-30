const MARKER = /(?<=^|\s)(\d{1,2})[.)]\s+/g;
const LINE_MARKER = /^(?:\d{1,2}[.)]|[-*•])\s+/;

// Agents write steps as one string, either one per line or numbered inline
// ("1. Open … 2. Select …"). Returns separate steps, or undefined when the
// text is not a list, so a single sentence is never shown as a list.
export function reproductionSteps(text: string): string[] | undefined {
  const lines = text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length > 1)
    return lines.map((line) => line.replace(LINE_MARKER, "").trim());
  const value = lines[0] ?? "";
  // Only a 1, 2, 3 sequence starting the text counts. Other numbers, such as
  // "Node 22." or "v1.2", stay part of the step they appear in.
  const markers: { start: number; end: number }[] = [];
  for (const match of value.matchAll(MARKER)) {
    if (Number(match[1]) !== markers.length + 1) continue;
    const start = match.index;
    if (!markers.length && start !== 0) return undefined;
    markers.push({ start, end: match.index + match[0].length });
  }
  if (markers.length < 2) return undefined;
  const steps = markers.map((marker, index) =>
    value.slice(marker.end, markers[index + 1]?.start ?? value.length).trim(),
  );
  return steps.every(Boolean) ? steps : undefined;
}
