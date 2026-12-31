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
  const chosen = value?.clis ?? [];
  return (
    <fieldset className="setup-section" aria-label="Tools">
      <Checkbox
        label="Select all"
        checked={chosen.length === CLI_IDS.length}
        indeterminate={chosen.length > 0 && chosen.length < CLI_IDS.length}
        onCheckedChange={(checked) =>
          change(selectClis(value, checked ? [...CLI_IDS] : []))
        }
      />
      {CLI_IDS.map((id) => (
        <Checkbox
          key={id}
          label={cliLabel(id)}
          checked={chosen.includes(id)}
          onCheckedChange={(checked) =>
            change(
              selectClis(
                value,
                checked
                  ? [...chosen, id]
                  : chosen.filter((item) => item !== id),
              ),
            )
          }
        />
      ))}
    </fieldset>
  );
}
