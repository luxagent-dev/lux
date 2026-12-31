import { useState } from "react";
import SegmentedControl from "./uiarc/segmented-control/segmented-control";
import { date, type FindingQueueDetail } from "./model";

type Change = FindingQueueDetail["activity"][number];
export function FindingActivity({
  activity,
  label,
}: {
  activity: Change[];
  label: (event: Change) => string;
}) {
  const [filter, setFilter] = useState("All");
  const list = activity
    .filter((item) => item.kind !== "closeReason")
    .toSorted((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  if (!list.length) return null;
  const category = (item: Change) =>
    item.kind === "note" ? "Notes" : "Changes";
  const options = ["All", "Changes", "Notes"]
    .map((value) => ({
      value,
      label: value,
      accessory: list.filter((e) => value === "All" || value === category(e))
        .length,
    }))
    .filter((choice) => choice.accessory);
  const current = options.some((o) => o.value === filter) ? filter : "All";
  const groups = new Map<string, Change[]>();
  for (const item of list) {
    if (current !== "All" && category(item) !== current) continue;
    const day = new Date(item.createdAt).toLocaleDateString(undefined, {
      year: "numeric",
      month: "short",
      day: "numeric",
    });
    groups.set(day, [...(groups.get(day) ?? []), item]);
  }
  return (
    <section aria-label="Activity" className="finding-changes">
      <h3>Activity</h3>
      {options.length > 2 && (
        <SegmentedControl
          label="Filter by type"
          options={options.map((o) => ({
            ...o,
            accessory: <span className="change-count">{o.accessory}</span>,
          }))}
          value={current}
          onValueChange={setFilter}
        />
      )}
      {[...groups].map(([day, events]) => (
        <section aria-label={day} key={day}>
          <h4>{day}</h4>
          <ol>
            {events.map((item) => (
              <li key={item.id}>
                <span className="member-avatar" aria-hidden="true">
                  {(item.actor || item.actorUserId).charAt(0).toUpperCase()}
                </span>
                <div>
                  <strong>{item.actor || item.actorUserId}</strong>
                  <p>{label(item)}</p>
                  {item.reason && <p>{item.reason}</p>}
                </div>
                <time title={date(item.createdAt)} dateTime={item.createdAt}>
                  {new Date(item.createdAt).toLocaleTimeString(undefined, {
                    hour: "numeric",
                    minute: "2-digit",
                  })}
                </time>
              </li>
            ))}
          </ol>
        </section>
      ))}
    </section>
  );
}
