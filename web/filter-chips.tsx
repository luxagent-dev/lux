import { Button } from "./arc/button.tsx";
import { CloseIcon } from "./icons.tsx";

export const severityLabels = {
  "": "Any severity",
  critical: "Critical",
  high: "High",
  medium: "Medium",
  low: "Low",
};

export type FilterChip = {
  key: string;
  text: string;
  /** Says what pressing it does. */
  name: string;
  off: () => void;
};

/** What is filtered now. Each chip says one thing and takes it away again. */
export function FilterChips({
  chips,
  clear,
}: {
  chips: FilterChip[];
  clear: () => void;
}) {
  return chips.length ? (
    <div className="finding-chips" role="group" aria-label="Active filters">
      {chips.map((chip) => (
        <Button
          key={chip.key}
          variant="ghost"
          size="sm"
          className="finding-chip"
          aria-label={chip.name}
          onClick={chip.off}
        >
          <span>{chip.text}</span>
          <CloseIcon size={14} />
        </Button>
      ))}
      {chips.length > 1 ? (
        <Button variant="ghost" size="sm" onClick={clear}>
          Clear all
        </Button>
      ) : null}
    </div>
  ) : null;
}
