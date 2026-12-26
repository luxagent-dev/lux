import type { Finding } from "../src/domain.ts";

const LEVELS = ["low", "medium", "high", "critical"] as const;

/** Four bars and a word. Quiet, because red means failing here, not severe. */
export function SeverityMark({ level }: { level: Finding["severity"] }) {
  const at = LEVELS.indexOf(level);
  const name = level.charAt(0).toUpperCase() + level.slice(1);
  return (
    <span className="severity-mark" role="img" aria-label={`${name} severity`}>
      <span className="severity-bars">
        {LEVELS.map((step, index) => (
          <span key={step} data-on={index <= at || undefined} />
        ))}
      </span>
      {name}
    </span>
  );
}
