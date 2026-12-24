import type { ComponentType } from "react";
import { how } from "./content/site.ts";
import { ActionLink } from "./action-link.tsx";
import { ChangeMap, Proof, Session } from "./islands.tsx";
import { Icon } from "./icons.tsx";
import { Glow } from "./motion.tsx";
import { Stack } from "./stack.tsx";
import { Section, SectionHeading } from "./ui.tsx";

const DEMOS: Record<(typeof how.steps)[number]["id"], ComponentType> = {
  plan: ChangeMap,
  test: Session,
  prove: Proof,
};

export function HowItWorks() {
  return (
    <Section id="how-it-works" label={how.label}>
      <SectionHeading heading={how} layout="center" />
      <Stack ids={how.steps.map((s) => s.id)}>
        {how.steps.map((step, i) => {
          const Demo = DEMOS[step.id];
          return (
            <article
              key={step.id}
              className="stack-face grid grid-cols-[minmax(0,1fr)] overflow-hidden rounded-[1.25rem] border border-line-strong bg-card lg:min-h-[24.5rem] lg:grid-cols-[26rem_minmax(0,1fr)]"
            >
              <div className="flex flex-col p-6 sm:p-8 lg:p-10">
                <h3 className="serif text-[2rem] leading-[1.1] text-ink sm:text-[2.25rem]">
                  <span className="mr-[0.4em] text-[#7b7b7b]">{i + 1}</span>
                  {step.title}
                </h3>
                <p className="mt-4 text-[1.125rem] font-medium leading-[1.75rem] text-[#9a9a9a]">
                  {step.text}
                </p>
                {step.you && (
                  <p className="mt-4 text-[1.125rem] font-medium leading-[1.75rem] text-ink">
                    {step.you}
                  </p>
                )}
                {step.link && (
                  <div className="mt-6 lg:mt-auto lg:pt-6">
                    <ActionLink
                      to={step.link}
                      className="group inline-flex items-center gap-[0.3125rem] rounded text-[1.125rem] font-medium leading-[1.375rem] text-[#fcfcfa] transition-opacity active:opacity-70"
                    >
                      {step.link.label}
                      <Icon
                        name="out"
                        className="size-[1.375rem] transition-transform group-hover:-translate-y-0.5 group-hover:translate-x-0.5"
                      />
                    </ActionLink>
                  </div>
                )}
              </div>
              <Glow
                x={38}
                y={70}
                size="16rem 12rem"
                color="#1d1d1a"
                base="#080808"
                className="flex items-center border-t border-line p-6 sm:p-8 lg:border-l lg:border-t-0 lg:px-9 lg:py-6"
              >
                <Demo />
              </Glow>
            </article>
          );
        })}
      </Stack>
    </Section>
  );
}
