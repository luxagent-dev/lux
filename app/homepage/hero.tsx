import { CodeBackground } from "./code-background.tsx";
import { hero, site } from "./content/site.ts";
import { Mark } from "./marks.tsx";
import { Lines, PillButton } from "./ui.tsx";

/** Desktop sizes come from `.hero` in landing.css: one unit that fits the 1440 x 900 composition to the window. */
export function Hero() {
  return (
    <section
      id="top"
      aria-label={site.brand}
      className="hero relative isolate flex min-h-svh flex-col overflow-hidden bg-page"
    >
      <div className="hero-copy relative z-10 mx-auto flex max-w-full shrink-0 flex-col items-center px-5 pb-2 pt-[6.5rem] text-center md:max-lg:pt-[9rem]">
        <h1 className="hero-title serif text-[2.25rem] leading-[1.02] text-[#e1e2e4] sm:text-[3.75rem]">
          <Lines text={hero.title} flow />
        </h1>
        <div className="hero-ctas mt-8 flex flex-wrap justify-center gap-2 sm:gap-3">
          <PillButton href={hero.cta.href} className="hero-cta px-5 sm:px-9">
            {hero.cta.label}
          </PillButton>
          <PillButton
            href={hero.source.href}
            variant="outline"
            newTab
            className="hero-cta px-4 sm:px-7"
          >
            <Mark id="github" className="size-[1.25rem]" />
            {hero.source.label}
          </PillButton>
        </div>
      </div>
      <CodeBackground />
    </section>
  );
}
