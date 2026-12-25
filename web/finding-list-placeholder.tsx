import { DownIcon, SearchIcon } from "./icons.tsx";
import { Pending, Placeholder } from "./loading.tsx";

const ROWS = [
  ["74%", 148],
  ["52%", 112],
  ["66%", 132],
  ["58%", 120],
  ["80%", 152],
  ["48%", 104],
] as const;

/** Rows laid out like FindingList, for a list that has not loaded. */
export function FindingRowsPlaceholder({
  label = "Loading findings",
}: {
  label?: string;
}) {
  return (
    <Pending label={label} className="finding-list">
      <div className="finding-list-group finding-list-group-pending">
        <Placeholder width={64} />
        <DownIcon size={12} className="finding-list-chevron" />
      </div>
      {ROWS.map(([title, meta], index) => (
        <div className="finding-list-row" key={index}>
          <div className="finding-list-title">
            <Placeholder width={title} />
          </div>
          <span className="finding-list-age">
            <Placeholder width={20} />
          </span>
          <div className="finding-list-meta">
            <Placeholder width={meta} />
          </div>
        </div>
      ))}
    </Pending>
  );
}

/** The whole list before its code or its workspace is here. Labels that never
    change are already in place, so only the rows arrive. */
export function FindingListPlaceholder({
  label = "Loading findings",
}: {
  label?: string;
}) {
  return (
    <div className="finding-inbox">
      <header className="page-top">
        <div className="finding-inbox-title">
          <h1>Findings</h1>
        </div>
      </header>
      <div className="finding-inbox-toolbar" aria-hidden="true">
        <div className="arc-search">
          <SearchIcon />
          <span>Search findings</span>
        </div>
        <span className="finding-toolbar-room" />
      </div>
      <div
        className="lux-filter-tabs finding-inbox-tabs finding-inbox-tabs-pending"
        aria-hidden="true"
      >
        <span data-active>
          Open
          <span />
        </span>
        <span>Assigned to me</span>
        <span>Done</span>
        <span>Snoozed</span>
      </div>
      <div className="finding-inbox-list">
        <FindingRowsPlaceholder label={label} />
      </div>
    </div>
  );
}
