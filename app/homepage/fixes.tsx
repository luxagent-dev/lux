import { fixes } from "./content/site.ts";
import { FixesDemo } from "./islands.tsx";
import { SectionHeading } from "./ui.tsx";

export function Fixes() {
  return (
    <section
      id="fixes"
      aria-label={fixes.label}
      className="border-t border-[#1b1b1b] py-20 lg:py-[7.5rem]"
    >
      <div className="wide">
        <SectionHeading
          heading={fixes}
          layout="left"
          className="wide-title mb-10 lg:mb-14"
        />
        <FixesDemo />
      </div>
    </section>
  );
}
