import type { ReactNode } from "react";
import { MAX_RUN_MINUTES } from "../src/run-limits.ts";
import {
  COST_LIMIT_SHORT_FIELD,
  TIME_LIMIT_FIELD,
} from "../src/run-cost-copy.ts";
import {
  describeAdvice,
  type RunSettings,
  type SettingsAdvice,
} from "../src/run-advice.ts";
import { MODELS, type ModelId } from "../src/models.ts";
import { Button } from "./arc/button.tsx";
import { ModelMenu } from "./model-menu.tsx";

/** What runs, on which model, for how long and for how much. */
export function RunLimitsRow({
  project,
  model,
  allowed,
  changeModel,
  minutes,
  defaultMinutes,
  changeMinutes,
  cost,
  changeCost,
  settings,
  advice,
  useRecommended,
  disabled,
}: {
  /** The project control. A new app has its own field above this row. */
  project?: ReactNode;
  model: ModelId;
  allowed: readonly ModelId[];
  changeModel: (model: ModelId) => void;
  minutes: string;
  defaultMinutes: string;
  changeMinutes: (minutes: string) => void;
  cost: string;
  changeCost: (cost: string) => void;
  settings: RunSettings;
  advice?: SettingsAdvice;
  useRecommended: () => void;
  disabled: boolean;
}) {
  const low = (setting: SettingsAdvice["warnings"][number]["setting"]) =>
    advice?.warnings.some((warning) => warning.setting === setting) ?? false;
  const text = advice && describeAdvice(settings, advice);
  const blocked = !allowed.includes(model);
  return (
    <div className="run-limits">
      <div className="run-limits-row" data-project={project ? "" : undefined}>
        {project}
        <ModelMenu
          value={model}
          allowed={allowed}
          low={blocked || low("model")}
          disabled={disabled}
          onChange={changeModel}
        />
        <label className="arc-field">
          <span className="arc-label">Time limit</span>
          <span
            className="arc-input unit-input"
            data-low={low("maxMinutes") || undefined}
          >
            {/* design-system: native input: the unit sits inside the field's frame. */}
            <input
              id="f-maxMinutes"
              aria-label={TIME_LIMIT_FIELD}
              type="number"
              inputMode="numeric"
              min={1}
              max={MAX_RUN_MINUTES}
              placeholder={defaultMinutes}
              value={minutes}
              disabled={disabled}
              onChange={(event) => changeMinutes(event.target.value)}
            />
            <span aria-hidden="true">min</span>
          </span>
        </label>
        <label className="arc-field">
          <span className="arc-label">Cost limit</span>
          <span
            className="arc-input unit-input"
            data-low={low("maxCostCents") || undefined}
          >
            <span aria-hidden="true">$</span>
            {/* design-system: native input: the unit sits inside the field's frame. */}
            <input
              id="f-maxCostDollars"
              aria-label={COST_LIMIT_SHORT_FIELD}
              type="number"
              inputMode="decimal"
              min={0.01}
              max={1000}
              step={0.01}
              required
              value={cost}
              disabled={disabled}
              onChange={(event) => changeCost(event.target.value)}
            />
          </span>
        </label>
      </div>
      {blocked ? (
        <p className="form-error">
          {MODELS[model].name} is not allowed by workspace policy. Choose
          another model.
        </p>
      ) : null}
      <div aria-live="polite">
        {text ? (
          <div className="low-settings" id="low-settings">
            <div>
              {text.lines.map((line) => (
                <p key={line}>{line}</p>
              ))}
              <p className="hint">{text.recommended}</p>
            </div>
            <Button onClick={useRecommended}>Use recommended</Button>
          </div>
        ) : null}
      </div>
    </div>
  );
}
