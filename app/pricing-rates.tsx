"use client";
import { useState } from "react";
import { FilterTabs } from "../web/ui.tsx";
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
type Plan = "hosted" | "self";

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
  const [plan, setPlan] = useState<Plan>("hosted");
  const factor = plan === "hosted" ? (100 + markupPercent) / 100 : 1;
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
        <FilterTabs
          label="Plan"
          variant="pills"
          value={plan}
          options={[
            ["hosted", "Hosted"],
            ["self", "Self-hosted"],
          ]}
          onChange={setPlan}
        />
      </div>
      <table className={styles.table}>
        <thead>
          <tr>
            <th>Model</th>
            <th>Input</th>
            <th>Output</th>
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
      <p className={styles.note}>
        {plan === "hosted"
          ? `US dollars per million tokens, including the ${markupPercent}% markup.`
          : "US dollars per million tokens, billed by your provider."}
      </p>
    </section>
  );
}
