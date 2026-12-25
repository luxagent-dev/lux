"use client";
import { useState } from "react";
import { FilterTabs } from "../web/filter-tabs.tsx";
import { PROVIDERS, type ProviderId } from "../src/models.ts";
import styles from "./pricing.module.css";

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

export default function PricingRates({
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
      <h2 id="rates">Model rates</h2>
      <div className={styles.controls}>
        <FilterTabs
          label="Provider"
          variant="pills"
          value={provider}
          options={Object.entries(PROVIDERS) as [ProviderId, string][]}
          onChange={setProvider}
        />
        {credits ? (
          <FilterTabs
            label="Plan"
            variant="pills"
            value={plan}
            options={[
              ["key", "Your key"],
              [
                "credits",
                <>
                  Lux credits{" "}
                  <span className={styles.markup}>+{markupPercent}%</span>
                </>,
              ],
            ]}
            onChange={setPlan}
          />
        ) : null}
      </div>
      <table className={styles.table}>
        <thead>
          <tr>
            <th>Model</th>
            <th>Input per 1M tokens</th>
            <th>Output per 1M tokens</th>
          </tr>
        </thead>
        <tbody>
          {shown.map((rate) => (
            <tr key={rate.id}>
              <td>
                {rate.name}
                {rate.isDefault ? (
                  <span className={styles.tag}>Default</span>
                ) : null}
              </td>
              <td>{usd(rate.input * factor)}</td>
              <td>{usd(rate.output * factor)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
