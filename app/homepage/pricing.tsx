import type { ReactNode } from "react";
import { CREDIT_PURCHASE_CENTS } from "../../src/pricing.ts";
import { COST_LIMIT_FIELD, TIME_LIMIT_FIELD } from "../../src/run-cost-copy.ts";
import { DEFAULT_TEST } from "../../src/test-defaults.ts";
import { exampleCost } from "../pricing-example.ts";
import { creditPrices, NEW_ACCOUNT_LIMIT } from "../pricing-content.ts";
import { pricing } from "./content/site.ts";
import { Icon } from "./icons.tsx";
import { Table } from "./reading/table.tsx";
import { PillButton, Section, SectionHeading } from "./ui.tsx";

const TEXT =
  "text-[1.125rem] font-medium leading-[1.75rem] text-[#a4a4a2] lg:text-[1.25rem] lg:leading-[1.875rem]";

/** How you pay and how you limit it, as two equal cards, then every price. */
export function Pricing() {
  const { credits, limits, all } = pricing;
  const now = Date.now();
  return (
    <Section id="pricing" label={pricing.label}>
      <SectionHeading heading={pricing} layout="left" />
      <div className="grid gap-4 md:grid-cols-2">
        <Card
          title={credits.title}
          text={credits.text(
            `$${CREDIT_PURCHASE_CENTS.min / 100}`,
            exampleCost(now),
          )}
        >
          <PillButton
            href={credits.button.href}
            chevron
            className="mt-8 w-full sm:w-[15rem]"
          >
            {credits.button.label}
          </PillButton>
          <p className={`mt-6 max-w-[31rem] ${TEXT}`}>{credits.ownKey}</p>
        </Card>
        <Card title={limits.title} text={limits.text}>
          <Limits />
        </Card>
      </div>
      <AllPrices label={all} now={now} />
    </Section>
  );
}

/** The two limits as they look in the agent form, with a new agent's values. */
function Limits() {
  const fields = [
    [TIME_LIMIT_FIELD, String(DEFAULT_TEST.maxMinutes)],
    [COST_LIMIT_FIELD, (DEFAULT_TEST.maxCostCents / 100).toFixed(2)],
  ];
  return (
    <div
      role="img"
      aria-label={fields.map(([name, value]) => `${name}: ${value}.`).join(" ")}
      className="mt-8 grid w-full gap-4 font-ui text-[max(0.9375rem,13px)] md:mt-auto md:pt-8"
    >
      {fields.map(([name, value]) => (
        <div key={name} aria-hidden="true">
          <span className="text-[#a4a4a2]">{name}</span>
          <span className="mt-1 flex h-10 items-center rounded-[0.5rem] border border-white/[0.1] bg-white/[0.04] px-3 tabular-nums text-ink">
            {value}
          </span>
        </div>
      ))}
    </div>
  );
}

function Card({
  title,
  text,
  children,
}: {
  title: string;
  text: string;
  children?: ReactNode;
}) {
  return (
    <article className="flex flex-col items-start rounded-[1.25rem] border border-line-strong bg-card p-6 transition-colors duration-300 hover:border-[#333] sm:p-8 lg:p-10">
      <h3 className="serif text-[2rem] leading-[1.1] text-ink lg:text-[2.5rem]">
        {title}
      </h3>
      <p className={`mt-4 max-w-[31rem] ${TEXT}`}>{text}</p>
      {children}
    </article>
  );
}

/**
 * Opens without scripts. The id is inside it, so a link to /#prices opens it:
 * browsers open a closed <details> to show the part an address names.
 */
function AllPrices({ label, now }: { label: string; now: number }) {
  const prices = creditPrices(now);
  return (
    <details className="group mt-6">
      <summary className="inline-flex min-h-11 cursor-pointer list-none items-center gap-[0.3125rem] rounded-[0.25rem] text-[1.125rem] font-medium leading-[1.375rem] text-ink outline-offset-[3px] focus-visible:outline-2 focus-visible:outline-accent [&::-webkit-details-marker]:hidden">
        {label}
        <Icon
          name="chevron"
          className="size-[1.25rem] transition-transform duration-200 group-open:rotate-90"
        />
      </summary>
      <div id="prices" className="scroll-mt-28 pt-4">
        <p className={`max-w-[40rem] ${TEXT}`}>
          {prices.example} {prices.fee} {NEW_ACCOUNT_LIMIT}
        </p>
        <p className={`mt-6 max-w-[40rem] ${TEXT}`}>{prices.text}</p>
        <Table
          head={["Model", "Input", "Cached input", "Output"]}
          rows={prices.models.map(({ name, input, cached, output }) => [
            <span key={name} className="whitespace-nowrap">
              {name}
            </span>,
            input,
            cached,
            output,
          ])}
        />
        <p className={`mt-6 max-w-[40rem] ${TEXT}`}>
          {prices.browser} {prices.cached}
        </p>
      </div>
    </details>
  );
}
