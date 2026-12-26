import { Select } from "./arc/select.tsx";
import { Input } from "./arc/field.tsx";
import { datePeriodLabels, type FindingDates } from "../src/finding-dates.ts";

export function FindingDateFields({
  value,
  change,
}: {
  value: FindingDates;
  change: (value: FindingDates) => void;
}) {
  return (
    <fieldset className="finding-date-fields">
      <legend>Created</legend>
      <Select
        aria-label="Created date"
        className={value.createdPeriod === "all" ? "arc-select-any" : undefined}
        value={value.createdPeriod}
        items={datePeriodLabels}
        onValueChange={(period) =>
          change({
            createdPeriod: period as FindingDates["createdPeriod"],
            timeZone: value.timeZone,
          })
        }
      />
      {value.createdPeriod === "custom" ? (
        <div className="finding-date-range">
          <Input
            label="From"
            type="date"
            value={value.createdFrom || ""}
            max={value.createdTo || undefined}
            onValueChange={(from) =>
              change({ ...value, createdFrom: from || undefined })
            }
          />
          <Input
            label="Through"
            type="date"
            value={value.createdTo || ""}
            min={value.createdFrom || undefined}
            onValueChange={(to) =>
              change({ ...value, createdTo: to || undefined })
            }
          />
        </div>
      ) : null}
      {value.createdPeriod !== "all" ? (
        <Input
          label="Time zone"
          value={value.timeZone}
          onValueChange={(timeZone) => change({ ...value, timeZone })}
        />
      ) : null}
    </fieldset>
  );
}
