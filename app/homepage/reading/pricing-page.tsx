import type { ReactNode } from "react";
import { HOSTED_MARKUP_PERCENT } from "../../../src/pricing.ts";
import {
  limits,
  plans,
  pricingExample,
  pricingRates,
} from "../../pricing-content.ts";
import { PublicLink } from "../action-link.tsx";
import { PillButton } from "../ui.tsx";
import { PricingRates } from "./pricing-rates.tsx";
import { HEADING, LINK, TEXT } from "./prose.tsx";
import { Table } from "./table.tsx";

// Shows the text between backticks as code.
const withCode = (text: string) =>
  text.split("`").map((part, index) =>
    index % 2 ? (
      <code key={part} className="font-mono text-[0.95em] text-ink">
        {part}
      </code>
    ) : (
      part
    ),
  );

/** One way to pay, as on the homepage. */
function Plan({
  id,
  name,
  where,
  price,
  points,
  children,
}: {
  id: string;
  name: string;
  where: string;
  price: string;
  points: ReactNode[];
  children: ReactNode;
}) {
  return (
    <section
      aria-labelledby={id}
      className="flex flex-col items-start rounded-[1.25rem] border border-line-strong bg-card p-6 sm:p-8 lg:p-10"
    >
      <h2
        id={id}
        className="serif text-[2rem] leading-[1.1] text-ink lg:text-[2.5rem]"
      >
        {name}
      </h2>
      <p className="mt-2 text-[1.0625rem] leading-6 text-[#858585]">{where}</p>
      <p className="mt-8 text-[1.125rem] font-[650] leading-6 text-ink">
        {price}
      </p>
      <ul className="mt-3 mb-8 w-full text-[1.0625rem] leading-6 text-[#a4a4a2] lg:mb-10">
        {points.map((point, index) => (
          <li key={index} className="border-t border-line py-3">
            {point}
          </li>
        ))}
      </ul>
      <div className="mt-auto w-full">{children}</div>
    </section>
  );
}

export function Pricing() {
  const now = Date.now();
  const example = pricingExample(now);
  return (
    <>
      <div className="mt-10 grid gap-4 md:grid-cols-2 lg:mt-14">
        {plans.map(({ id, title, where, price, points, action }, index) => (
          <Plan
            key={id}
            id={id}
            name={title}
            where={where}
            price={price}
            points={points.map(withCode)}
          >
            <PillButton
              href={action.href}
              variant={index ? "dark" : undefined}
              chevron
              className={`w-full ${index ? "sm:w-[17rem]" : "sm:w-[15rem]"}`}
            >
              {action.label}
            </PillButton>
          </Plan>
        ))}
      </div>

      <section aria-labelledby="example">
        <h2 id="example" className={HEADING}>
          {example.title}
        </h2>
        <p className={`mt-4 max-w-[40rem] ${TEXT}`}>{example.text}</p>
        <Table
          head={[
            <span key="cost" className="sr-only">
              Cost
            </span>,
            "Your key",
            "Lux credits",
          ]}
          rows={example.rows.map(({ name, key, credits }) => [
            name,
            key,
            credits,
          ])}
          total
        />
      </section>

      <PricingRates
        rates={pricingRates(now)}
        markupPercent={HOSTED_MARKUP_PERCENT}
      />

      <section aria-labelledby="limits">
        <h2 id="limits" className={HEADING}>
          {limits.title}
        </h2>
        <dl className="mt-6 rounded-[1.25rem] border border-line-strong bg-card">
          {limits.questions.map(({ question, answer, fields }) => (
            <Answer key={question} ask={question}>
              {answer}
              {fields && (
                <div
                  role="img"
                  aria-label={fields
                    .map(([name, value]) => `${name}: ${value}.`)
                    .join(" ")}
                  className="mt-4 grid gap-4 font-ui text-[max(0.9375rem,13px)] sm:grid-cols-2"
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
              )}
            </Answer>
          ))}
        </dl>
      </section>

      <div className="mt-14 flex flex-wrap items-center gap-x-6 gap-y-4 lg:mt-16">
        <PillButton href="/sign-up" chevron className="w-full sm:w-[15rem]">
          Create an account
        </PillButton>
        <span className="text-[1.125rem] text-[#a4a4a2]">
          Questions?{" "}
          <PublicLink href="/support" className={LINK}>
            Contact support
          </PublicLink>
        </span>
      </div>
    </>
  );
}

function Answer({ ask, children }: { ask: string; children: ReactNode }) {
  return (
    <div className="grid gap-x-10 gap-y-2 border-t border-line p-6 first:border-t-0 sm:p-8 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.6fr)]">
      <dt className="text-[1.125rem] font-[650] leading-7 text-ink">{ask}</dt>
      <dd className="text-[1.0625rem] leading-7 text-[#c4c4c2]">{children}</dd>
    </div>
  );
}
