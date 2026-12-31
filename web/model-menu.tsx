import { useEffect, useRef, useState } from "react";
import { MODELS, type ModelId } from "../src/models.ts";
import {
  modelGroup,
  modelsInGroup,
  suggestedCostCents,
  type ModelGroup,
} from "../src/run-advice.ts";
import { Menu } from "./arc/menu.tsx";
import { NextIcon, UpDownIcon } from "./icons.tsx";
import { ModelMark } from "./model-label.tsx";
import { dollars } from "./model.ts";

// Smaller and older models stay out of the list until someone asks for them.
const HIDDEN = [
  {
    group: "small",
    show: "Show smaller models",
    label: "Small, for one specific check",
  },
  { group: "older", show: "Show older models", label: "Older" },
] as const;

export function ModelMenu({
  value,
  allowed,
  low,
  disabled,
  onChange,
}: {
  value: ModelId;
  allowed: readonly ModelId[];
  low: boolean;
  disabled?: boolean;
  onChange: (model: ModelId) => void;
}) {
  const [shown, setShown] = useState<ModelGroup[]>([]);
  // The first model of a group that was just shown takes the focus from the
  // item that showed it.
  const revealed = useRef<HTMLElement>(null);
  const [reveal, setReveal] = useState<ModelGroup>();
  useEffect(() => {
    if (reveal) revealed.current?.focus();
  }, [reveal]);
  const group = (name: ModelGroup, label: string, price = false) => {
    const models = modelsInGroup(name).filter((id) => allowed.includes(id));
    return models.length ? (
      <Menu.Group key={name}>
        <Menu.Label>
          <span className="model-menu-heading">
            {label}
            {price ? <span>Suggested cost limit</span> : null}
          </span>
        </Menu.Label>
        {models.map((id, index) => (
          <Menu.RadioItem
            key={id}
            value={id}
            icon={<ModelMark model={id} />}
            ref={name === reveal && !index ? revealed : undefined}
          >
            <span className="arc-item-text">{MODELS[id].name}</span>
            <span className="arc-item-value">
              {dollars(suggestedCostCents(id) * 10000)}
            </span>
          </Menu.RadioItem>
        ))}
      </Menu.Group>
    ) : null;
  };
  const firstOpen = group("recommended", "Recommended", true)
    ? "recommended"
    : "stronger";
  return (
    <div className="arc-field">
      <span className="arc-label" aria-hidden="true">
        Model
      </span>
      <Menu
        onOpenChange={(open) => {
          if (open) setShown([modelGroup(value)]);
          setReveal(undefined);
        }}
      >
        <Menu.Trigger
          id="f-model"
          className="arc-select"
          aria-label={`Model: ${MODELS[value].name}`}
          data-low={low || undefined}
          disabled={disabled}
        >
          <ModelMark model={value} />
          <span className="arc-select-value">{MODELS[value].name}</span>
          <span className="arc-select-icon">
            <UpDownIcon size={14} />
          </span>
        </Menu.Trigger>
        <Menu.Content className="model-menu">
          <Menu.RadioGroup
            value={value}
            onValueChange={(next) => onChange(next as ModelId)}
          >
            {group("recommended", "Recommended", true)}
            {group("stronger", "Stronger", firstOpen === "stronger")}
            {HIDDEN.map(({ group: name, show, label }) =>
              shown.includes(name) ? (
                group(name, label)
              ) : modelsInGroup(name).some((id) => allowed.includes(id)) ? (
                <Menu.Item
                  key={name}
                  closeOnClick={false}
                  onClick={() => {
                    setShown((current) => [...current, name]);
                    setReveal(name);
                  }}
                >
                  <span className="arc-item-text">{show}</span>
                  <NextIcon size={14} className="model-menu-show" />
                </Menu.Item>
              ) : null,
            )}
          </Menu.RadioGroup>
        </Menu.Content>
      </Menu>
    </div>
  );
}
