import { PublicLink } from "./action-link.tsx";
import { ChangingName } from "./changing-name.tsx";
import { faq } from "./content/site.ts";
import type { LinkTo } from "./content/types.ts";
import { LINK, MEASURE } from "./reading/prose.tsx";
import { Section, SectionHeading } from "./ui.tsx";

function Answer({ text, link }: { text: string; link?: LinkTo }) {
  if (!link) return text;
  const [before, after] = text.split(link.label);
  return (
    <>
      {before}
      <PublicLink href={link.href} className={`${LINK} whitespace-nowrap`}>
        {link.label}
      </PublicLink>
      {after}
    </>
  );
}

/** The browser opens and closes the answers, so this works without JavaScript. */
export function Faq() {
  return (
    <Section id="faq" label={faq.label} wide>
      {/* the same halves as the two cards of the pricing above */}
      <div className="lg:grid lg:grid-cols-2 lg:gap-4">
        <SectionHeading heading={faq} layout="left" className="mb-10 lg:mb-0" />
        <div className="border-b border-line-strong">
          {faq.questions.map(({ question, changing, answer, link }, i) => (
            <details
              key={question}
              open={i === 0}
              className="group border-t border-line-strong"
            >
              <summary className="flex cursor-pointer list-none items-center justify-between gap-6 rounded-[0.25rem] py-5 text-[1.125rem] font-medium leading-[1.75rem] text-ink lg:text-[1.25rem] lg:leading-[1.875rem] [&::-webkit-details-marker]:hidden">
                {changing ? (
                  <span>
                    <span className="sr-only">{question}</span>
                    <span aria-hidden="true">
                      {changing.start}
                      <ChangingName names={changing.names} end={changing.end} />
                    </span>
                  </span>
                ) : (
                  question
                )}
                {/* a plus, and a minus once the answer is open */}
                <span
                  aria-hidden="true"
                  className="relative size-[13px] shrink-0 text-muted transition-colors duration-200 group-hover:text-ink"
                >
                  <span className="absolute inset-x-0 top-[6px] h-px bg-current" />
                  <span className="absolute inset-y-0 left-[6px] w-px bg-current transition-transform duration-200 group-open:scale-y-0 motion-reduce:transition-none" />
                </span>
              </summary>
              <p
                className={`${MEASURE} pb-8 text-[1.125rem] font-medium leading-[1.75rem] text-[#a4a4a2]`}
              >
                <Answer text={answer} link={link} />
              </p>
            </details>
          ))}
        </div>
      </div>
    </Section>
  );
}
