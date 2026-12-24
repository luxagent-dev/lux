import { hero, site } from "./content/site.ts";
import { LightSweep } from "./light-sweep.tsx";
import { Lines, PillButton } from "./ui.tsx";

/** Desktop sizes come from `.hero` in globals.css: one unit that fits the 1440 x 1024 composition to the window. */
export function Hero() {
  return (
    <section
      id="top"
      aria-label={site.brand}
      className="hero relative isolate min-h-svh overflow-hidden bg-[#040404]"
    >
      <LightSweep />
      <div className="hero-copy relative z-10 mx-auto flex flex-col items-center px-5 pb-16 pt-[17.5rem] text-center md:max-lg:pt-[20rem]">
        <h1 className="hero-title serif text-[2.625rem] leading-[1.02] text-[#e1e2e4] sm:text-[3.75rem]">
          <Lines text={hero.title} flow />
        </h1>
        <p className="hero-sub mt-4 max-w-[30rem] text-[1.125rem] font-medium leading-[1.625rem] text-[#7d7d7d]">
          {hero.text}
        </p>
        <PillButton href={hero.cta.href} className="hero-cta mt-9 px-9">
          {hero.cta.label}
        </PillButton>
      </div>
    </section>
  );
}
