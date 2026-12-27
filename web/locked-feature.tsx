import { LockIcon } from "./icons.tsx";

/**
 * A feature Lux has not built yet, shown where it will live. It is plain text,
 * never a control: nothing to focus, press or open, and no data.
 */
export function LockedFeature({
  name,
  className,
}: {
  name: string;
  className?: string;
}) {
  return (
    <p className={className ? `locked-feature ${className}` : "locked-feature"}>
      <LockIcon />
      <span className="locked-feature-name">{name}</span>{" "}
      <span className="locked-feature-note">Coming soon</span>
    </p>
  );
}
