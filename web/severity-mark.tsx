import type { Finding } from "../src/domain.ts";

const LEVELS = ["low", "medium", "high", "critical"] as const;

export function SeverityMark({ level }: { level: Finding["severity"] }) {
  const at = LEVELS.indexOf(level);
  const name = level.charAt(0).toUpperCase() + level.slice(1);
  return (
    <span className="severity-mark" role="img" aria-label={`${name} severity`}>
      <span className="severity-grid" aria-hidden="true">
        {[2, 3, 0, 1].map((index) => (
          <span key={LEVELS[index]} data-on={index <= at || undefined} />
        ))}
      </span>
      {name}
    </span>
  );
}
