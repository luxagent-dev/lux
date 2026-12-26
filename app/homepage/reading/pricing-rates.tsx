"use client";
import { useState } from "react";
import { PROVIDERS, type ProviderId } from "../../../src/models.ts";
import { Segmented } from "../segmented.tsx";
import { HEADING } from "./prose.tsx";
import { Table } from "./table.tsx";

export type Rate = {
  id: string;
  name: string;
  provider: ProviderId;
  input: number;
  output: number;
  isDefault: boolean;
};
type Plan = "key" | "credits";

const usd = (dollars: number) =>
  `$${(Math.round(dollars * 100 + 1e-6) / 100).toFixed(2)}`;

export function PricingRates({
  rates,
  markupPercent,
}: {
  rates: Rate[];
  markupPercent: number;
}) {
  const [provider, setProvider] = useState<ProviderId>("openai");
  const [plan, setPlan] = useState<Plan>("key");
  // Lux credits run Claude models only.
  const credits = provider === "anthropic";
  const factor =
    credits && plan === "credits" ? (100 + markupPercent) / 100 : 1;
  const shown = rates
    .filter((rate) => rate.provider === provider)
    .sort((a, b) => a.input - b.input || a.output - b.output);
  return (
    <section aria-labelledby="rates">
      <h2 id="rates" className={HEADING}>
        Model rates
      </h2>
      <div className="mt-6 flex flex-wrap justify-between gap-3">
        <Segmented
          label="Provider"
          value={provider}
          options={Object.entries(PROVIDERS) as [ProviderId, string][]}
          onChange={setProvider}
          className="max-sm:w-full"
        />
        {credits ? (
          <Segmented
            label="Plan"
            value={plan}
            options={[
              ["key", "Your key"],
              ["credits", `Lux credits +${markupPercent}%`],
            ]}
            onChange={setPlan}
            className="max-sm:w-full"
          />
        ) : null}
      </div>
      <Table
        head={["Model", "Input per 1M tokens", "Output per 1M tokens"]}
        rows={shown.map((rate) => [
          <>
            {rate.name}
            {rate.isDefault ? (
              <span className="ml-2 font-normal text-[#858585]">Default</span>
            ) : null}
          </>,
          usd(rate.input * factor),
          usd(rate.output * factor),
        ])}
      />
    </section>
  );
}
