import { Checkbox } from "@cloudflare/kumo/components/checkbox";
import { CLI_IDS, cliLabel } from "../src/cli-catalog.ts";
import {
  selectClis,
  isCatalogPlan,
  type SoftwarePlan,
} from "../src/software-plan.ts";
export function CliSelection({
  value,
  change,
}: {
  value?: SoftwarePlan;
  change: (value: SoftwarePlan | undefined) => void;
}) {
  if (value && !isCatalogPlan(value)) return null;
  return (
    <fieldset className="setup-section">
      <legend>CLIs</legend>
      {CLI_IDS.map((id) => (
        <Checkbox
          key={id}
          label={cliLabel(id)}
          checked={value?.clis?.includes(id) || false}
          onCheckedChange={(checked) =>
            change(
              selectClis(
                value,
                checked
                  ? [...(value?.clis || []), id]
                  : (value?.clis || []).filter((item) => item !== id),
              ),
            )
          }
        />
      ))}
    </fieldset>
  );
}
