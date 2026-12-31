import { Input } from "@cloudflare/kumo/components/input";
import { previewSchedule } from "../src/schedule.ts";
import { weekDays } from "./model.ts";
import {
  describeSchedule,
  EVERY_DAY,
  monthlyRunLimit,
  timeZoneName,
  timeZones,
  zoneLabel,
  type SimpleSchedule,
} from "./schedule/schedule-form.ts";
import { NativeSelect } from "./ui.tsx";

export type SimpleScheduleDraft = {
  cronExpression: string;
  scheduleTimeZone: string;
  maxMinutes: string;
  maxCostDollars: string;
  maxRunsPerMonth: string;
  // Limits and use of a saved schedule. A new one has none.
  scheduleEndAt?: string;
  maxScheduledRuns?: string;
  maxScheduledCostDollars?: string;
  scheduledRunsTotal?: number;
  scheduledRuns?: number;
  scheduledMonth?: string;
  scheduledCostCapacityCents?: number;
};

function nextRunText(draft: SimpleScheduleDraft) {
  try {
    const [next] = previewSchedule(
      {
        intervalMinutes: 0,
        cronExpression: draft.cronExpression,
        scheduleTimeZone: draft.scheduleTimeZone,
        scheduleEndAt: draft.scheduleEndAt
          ? new Date(draft.scheduleEndAt).toISOString()
          : undefined,
        maxScheduledRuns: draft.maxScheduledRuns
          ? Number(draft.maxScheduledRuns)
          : undefined,
        maxScheduledCostCents: draft.maxScheduledCostDollars
          ? Math.round(Number(draft.maxScheduledCostDollars) * 100)
          : undefined,
        maxMinutes: Number(draft.maxMinutes),
        maxCostCents: Math.round(Number(draft.maxCostDollars) * 100) || 100,
        scheduledRunsTotal: draft.scheduledRunsTotal,
        scheduledRuns: draft.scheduledRuns,
        scheduledMonth: draft.scheduledMonth,
        scheduledCostCapacityCents: draft.scheduledCostCapacityCents,
        scheduleWindow: {
          days: [...EVERY_DAY],
          start: "00:00",
          end: "24:00",
          maxRunsPerMonth: Number(draft.maxRunsPerMonth),
        },
      },
      Date.now(),
      1,
    );
    if (!next) return "No runs before the schedule ends.";
    return `Next run ${new Intl.DateTimeFormat("en-US", {
      timeZone: draft.scheduleTimeZone,
      weekday: "short",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    }).format(new Date(next))}.`;
  } catch {
    return "";
  }
}

/** The days, time and spending of an hourly, daily or weekly schedule. */
export function SimpleScheduleFields({
  draft,
  schedule,
  choose,
  setTimeZone,
}: {
  draft: SimpleScheduleDraft;
  schedule: SimpleSchedule;
  choose: (schedule: SimpleSchedule) => void;
  setTimeZone: (zone: string) => void;
}) {
  const runs = Math.min(
    monthlyRunLimit(schedule),
    Number(draft.maxScheduledRuns) || Infinity,
  );
  const perRun = Number(draft.maxCostDollars);
  return (
    <>
      {schedule.frequency === "weekly" ? (
        <div
          className="lux-filter-pills schedule-day-picker"
          role="group"
          aria-label="Days"
        >
          {weekDays.map((day, index) => {
            const on = schedule.days.includes(index);
            return (
              // design-system: native button: FilterTabs pills with several days pressed at once.
              <button
                key={day}
                type="button"
                aria-pressed={on}
                // A weekly schedule keeps at least one day.
                disabled={on && schedule.days.length === 1}
                onClick={() =>
                  choose({
                    ...schedule,
                    days: on
                      ? schedule.days.filter((value) => value !== index)
                      : [...schedule.days, index].toSorted((a, b) => a - b),
                  })
                }
              >
                {day.slice(0, 3)}
              </button>
            );
          })}
        </div>
      ) : null}
      {schedule.frequency === "hourly" ? null : (
        <div className="field-row">
          <Input
            id="f-scheduleTime"
            label="Time"
            type="time"
            required
            value={schedule.time}
            onValueChange={(time) => time && choose({ ...schedule, time })}
          />
          <label className="model-choice">
            Time zone
            <NativeSelect
              id="f-scheduleTimeZone"
              value={draft.scheduleTimeZone}
              onChange={(event) => setTimeZone(event.target.value)}
            >
              {timeZones(draft.scheduleTimeZone).map((zone) => (
                <option key={zone} value={zone}>
                  {timeZoneName(zone)}
                </option>
              ))}
            </NativeSelect>
          </label>
        </div>
      )}
      <div className="schedule-summary" aria-live="polite">
        <strong>
          {describeSchedule(schedule)}
          {schedule.frequency === "hourly"
            ? ""
            : ` ${zoneLabel(draft.scheduleTimeZone)}`}
        </strong>
        <span>
          Up to {runs} runs a month
          {perRun > 0
            ? `, or $${(runs * perRun).toFixed(2)} at $${perRun.toFixed(2)} per run`
            : ""}
          . {nextRunText(draft)}
        </span>
      </div>
    </>
  );
}
