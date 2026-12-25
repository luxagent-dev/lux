import { pricing } from "./content/site.ts";
import type { LinkTo } from "./content/types.ts";
import { PillButton, Section, SectionHeading } from "./ui.tsx";

/** The two ways to pay. The dashboard shows every price before someone pays. */
export function Pricing() {
  return (
    <Section
      id="pricing"
      label={pricing.label}
      className="isolate overflow-x-clip"
    >
      <SectionHeading heading={pricing} layout="left" />
      <div className="grid gap-4 md:grid-cols-2">
        <Way {...pricing.credits} />
        <Way {...pricing.ownKey} />
      </div>
    </Section>
  );
}

/** One way to pay. The one with a label is the one to pick, so it is lit. */
function Way({
  title,
  text,
  button,
  label,
}: {
  title: string;
  text: string;
  button: LinkTo;
  label?: string;
}) {
  return (
    <article
      className={`relative flex flex-col items-start rounded-[1.25rem] border p-6 transition-colors duration-300 sm:p-8 lg:p-10 ${
        label
          ? "lit border-[#4a4a4a] bg-[#141414] hover:border-[#858585]"
          : "border-line-strong hover:border-[#343434]"
      }`}
    >
      {label && (
        // On the edge, so it never moves the title.
        <p className="absolute -top-3 right-6 rounded-[0.375rem] bg-highlight px-2 text-[max(0.875rem,12px)] font-medium leading-6 text-[#141414] sm:right-8 lg:right-10">
          {label}
        </p>
      )}
      <h3 className="serif text-[2rem] leading-[1.1] text-ink lg:text-[2.5rem]">
        {title}
      </h3>
      <p className="mt-4 mb-8 max-w-[31rem] text-[1.125rem] font-medium leading-[1.75rem] text-[#a4a4a2] lg:text-[1.25rem] lg:leading-[1.875rem]">
        {text}
      </p>
      <PillButton
        href={button.href}
        variant={label ? "cream" : "dark"}
        chevron
        className="mt-auto w-full sm:w-[15rem]"
      >
        {button.label}
      </PillButton>
    </article>
  );
}
