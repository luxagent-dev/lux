import { Fragment } from "react";
import { MODELS } from "../src/models.ts";
import { targetName } from "../src/repository-address.ts";
import {
  COST_LIMIT_SHORT_FIELD,
  TIME_LIMIT_FIELD,
} from "../src/run-cost-copy.ts";
import { settings, type Investigation } from "./investigation-draft.ts";
import { describeSchedule } from "./schedule/schedule-form.ts";

function describe(
  { schedule, zone, manual }: ReturnType<typeof settings>,
  fullZone: boolean,
) {
  if (!schedule || !zone) return { days: manual ? "Manual" : "Now", time: "" };
  const [days, time] = describeSchedule(schedule).split(" at ");
  const label = fullZone
    ? zone.replaceAll("_", " ")
    : (new Intl.DateTimeFormat("en-US", {
        timeZone: zone,
        timeZoneName: "shortGeneric",
      })
        .formatToParts()
        .find((p) => p.type === "timeZoneName")?.value ?? zone);
  return {
    days: days === "Every weekday" ? "Weekdays" : days!,
    time: time
      ? time.replace(":00 ", " ") + " " + label
      : fullZone
        ? label
        : "",
  };
}

export function recoveryRows(original: Investigation, current: Investigation) {
  const a = settings(original),
    b = settings(current);
  const rows: [string, string, string][] = [];
  function changed(label: string, before: string, after: string) {
    if (before !== after) rows.push([label, before, after]);
  }
  const branch = (s: typeof a) =>
    s.app ? "" : s.branch || s.defaultBranch || "Default branch";
  const app = (s: typeof a) => s.app && targetName(s.app);
  const payment = (s: typeof a) =>
    s.payment
      ? s.payment === "prepaid"
        ? "Lux credits"
        : "My Anthropic key"
      : "";
  const x = describe(a, a.zone !== b.zone),
    y = describe(b, a.zone !== b.zone);
  const schedule = (s: typeof x) =>
    s.time ? s.days + " at " + s.time : s.days;
  changed("Agent name", a.name ?? "", b.name ?? "");
  changed("Branch", branch(a), branch(b));
  changed("Running app", app(a), app(b));
  changed(COST_LIMIT_SHORT_FIELD, a.cost, b.cost);
  changed(TIME_LIMIT_FIELD, a.minutes, b.minutes);
  if (x.days === y.days) changed(x.days, x.time, y.time);
  else changed("Schedule", schedule(x), schedule(y));
  changed("Pay with", payment(a), payment(b));
  changed("Model", MODELS[a.model].name, MODELS[b.model].name);
  return rows.length
    ? rows
    : [
        a.app ? ["Running app", app(a)] : ["Branch", branch(a)],
        ["Schedule", schedule(x)],
      ];
}

export function InvestigationRecovery({
  original,
  current,
  saved,
  inline,
}: {
  original: Investigation;
  current: Investigation;
  saved: boolean;
  /** On a page, where no window title says that it was saved. */
  inline: boolean;
}) {
  const rows = recoveryRows(original, saved ? current : original);
  const edited = rows[0]!.length === 3;
  const value = (text: string | undefined) =>
    text || (
      <span role="img" aria-label="None">
        —
      </span>
    );
  return (
    <div className="investigation-form investigation-recovery" role="status">
      {!saved && (
        <div>
          We can't reach Lux to check if this was saved. We kept your draft.
        </div>
      )}
      {inline && saved && <h2>Investigation saved</h2>}
      <strong>{original.repository}</strong>
      <div className={edited ? "recovery-rows edited" : "recovery-rows"}>
        {edited && (
          <>
            <span />
            <span>Saved</span>
            <span>Unsaved</span>
          </>
        )}
        {rows.map(([label, before, after]) => (
          <Fragment key={label}>
            <span>{label}</span>
            <div>{value(before)}</div>
            {edited && <div>{value(after)}</div>}
          </Fragment>
        ))}
      </div>
    </div>
  );
}
