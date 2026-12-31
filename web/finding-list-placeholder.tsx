import { FilterIcon } from "./icons.tsx";
import { Pending, Placeholder } from "./loading.tsx";

const ROWS = ["82%", "64%", "90%", "72%", "86%", "58%"] as const;

/** Rows laid out like FindingList, for a list that has not loaded. */
export function FindingRowsPlaceholder({
  label = "Loading findings",
}: {
  label?: string;
}) {
  return (
    <Pending label={label} className="finding-list">
      {ROWS.map((title, index) => (
        <div className="finding-list-row" key={index}>
          <span className="finding-list-dot" />
          <span className="finding-list-title">
            <Placeholder width={title} />
          </span>
          <span className="finding-list-state" />
          <span className="finding-list-facts">
            <span className="severity-mark">
              <Placeholder width={64} />
            </span>
            <span className="finding-list-area">
              <Placeholder width={88} />
            </span>
          </span>
          <span className="finding-list-age">
            <Placeholder width={20} />
          </span>
        </div>
      ))}
    </Pending>
  );
}

/** The whole list before its code or its workspace is here. What never
    changes is already in place, so only the rows arrive. */
export function FindingListPlaceholder({
  label = "Loading findings",
}: {
  label?: string;
}) {
  return (
    <div className="finding-inbox finding-queue">
      <header className="page-top">
        <h1>Findings</h1>
        <span className="frame-action" aria-hidden="true">
          <FilterIcon size={17} />
        </span>
      </header>
      <FindingRowsPlaceholder label={label} />
    </div>
  );
}
