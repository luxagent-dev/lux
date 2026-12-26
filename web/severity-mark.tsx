import type { Finding } from "../src/domain.ts";

const LEVELS = ["low", "medium", "high", "critical"] as const;

/** A neutral severity mark and word. The inbox uses four square cells. */
export function SeverityMark({
  level,
  grid = false,
}: {
  level: Finding["severity"];
  grid?: boolean;
}) {
  const at = LEVELS.indexOf(level);
  const name = level.charAt(0).toUpperCase() + level.slice(1);
  return (
    <span className="severity-mark" role="img" aria-label={`${name} severity`}>
      <span
        className={grid ? "severity-grid" : "severity-bars"}
        aria-hidden="true"
      >
        {(grid ? [2, 3, 0, 1] : [0, 1, 2, 3]).map((index) => (
          <span key={LEVELS[index]} data-on={index <= at || undefined} />
        ))}
      </span>
      {name}
    </span>
  );
}
