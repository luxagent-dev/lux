import { useState, useRef } from "react";
import {
  Popover,
  PopoverTrigger,
  PopoverContent,
} from "./uiarc/popover/popover";
import { SearchField } from "./uiarc/search-field/search-field";
import { CheckIcon, UpDownIcon } from "./icons";
import { ModelLabel } from "./model-label";
import { MODELS, PROVIDERS, modelProvider, type ModelId } from "../src/models";
export function ModelPicker({
  label,
  value,
  models,
  change,
  disabled,
}: {
  label: string;
  value: ModelId;
  models: readonly ModelId[];
  change: (v: ModelId) => void;
  disabled: boolean;
}) {
  const [open, set] = useState(false),
    [query, type] = useState(""),
    refs = useRef<(HTMLButtonElement | null)[]>([]);
  const rows = models.filter((m) =>
    (MODELS[m].name + " " + PROVIDERS[modelProvider(m)])
      .toLowerCase()
      .includes(query.trim().toLowerCase()),
  );
  return (
    <div className="mp-wrap">
      <span>{label}</span>
      <Popover
        open={open}
        onOpenChange={(v) => {
          type("");
          set(v);
        }}
      >
        <PopoverTrigger
          className="mp-trigger"
          disabled={disabled}
          aria-label={
            label +
            ": " +
            MODELS[value].name +
            " (" +
            PROVIDERS[modelProvider(value)] +
            ")"
          }
        >
          <ModelLabel model={value} />
          <UpDownIcon size={16} />
        </PopoverTrigger>
        <PopoverContent
          aria-label="Choose model"
          className="mp-popup"
          collisionPadding={
            typeof window !== "undefined" &&
            window.matchMedia("(max-width: 640px)").matches
              ? { top: 158, bottom: 68, left: 10, right: 10 }
              : 10
          }
          onKeyDown={(e) => {
            if (
              e.key === "Enter" &&
              e.target instanceof HTMLInputElement &&
              rows.length === 1
            ) {
              e.preventDefault();
              refs.current[0]?.click();
              return;
            }
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              let i = refs.current.indexOf(
                document.activeElement as HTMLButtonElement,
              );
              refs.current[
                i < 0
                  ? e.key === "ArrowDown"
                    ? 0
                    : rows.length - 1
                  : (i + (e.key === "ArrowDown" ? 1 : -1) + rows.length) %
                    rows.length
              ]?.focus();
            }
          }}
        >
          <SearchField
            aria-label="Search models"
            label="Search models"
            placeholder="Search models"
            value={query}
            onValueChange={type}
          />
          <div className="mp-options">
            {rows.map((m, i) => (
              /* design-system: native button: Model options use roving focus in the filtered popover. */
              <button
                type="button"
                key={m}
                ref={(el) => {
                  refs.current[i] = el;
                }}
                aria-pressed={value === m}
                onClick={() => {
                  if (!disabled && models.includes(m)) {
                    change(m);
                    set(false);
                    type("");
                  }
                }}
              >
                <ModelLabel model={m} />
                {m === value && <CheckIcon size={16} />}
              </button>
            ))}
            {!rows.length && <p role="status">No matching models.</p>}
          </div>
        </PopoverContent>
      </Popover>
      {!models.includes(value) && (
        <p role="alert">This model isn’t available in this workspace.</p>
      )}
    </div>
  );
}
