import { TextLink } from "./action-link.tsx";
import { pricing } from "./content/site.ts";
import { PillButton, Section, SectionHeading } from "./ui.tsx";

/** The two ways to pay, as two equal cards. */
export function Pricing() {
  const { ways } = pricing;
  return (
    <Section id="pricing" label={pricing.label}>
      <SectionHeading heading={pricing} layout="left" />
      <div className="grid gap-4 md:grid-cols-2">
        {ways.map((way, i) => (
          <article
            key={way.title}
            className="flex flex-col items-start rounded-[1.25rem] border border-line-strong bg-card p-6 transition-colors duration-300 hover:border-[#333] sm:p-8 lg:p-10"
          >
            <h3 className="serif text-[2rem] leading-[1.1] text-ink lg:text-[2.5rem]">
              {way.title}
            </h3>
            <p className="mt-4 mb-8 max-w-[31rem] text-[1.125rem] font-medium leading-[1.75rem] text-[#a4a4a2] lg:text-[1.25rem] lg:leading-[1.875rem] md:mb-auto md:pb-9">
              {way.text}
            </p>
            <PillButton
              href={way.button.href}
              variant={i ? "dark" : "cream"}
              chevron
              className="w-full sm:w-[15rem]"
            >
              {way.button.label}
            </PillButton>
          </article>
        ))}
      </div>
      <div className="mt-8">
        <TextLink to={pricing.prices} />
      </div>
    </Section>
  );
}
