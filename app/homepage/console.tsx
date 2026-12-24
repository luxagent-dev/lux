import { product } from "./content/site.ts";
import { ConsoleDemo } from "./islands.tsx";
import { Section, SectionHeading } from "./ui.tsx";

export function Console() {
  return (
    // No line and less room above it: the hero fades out into this section. A link to it stops early by the
    // same amount, so the heading stays clear of the nav.
    <Section
      id="product"
      label={product.label}
      className="isolate scroll-mt-10 overflow-x-clip border-t-0 pt-10 lg:scroll-mt-12 lg:pt-[4.5rem]"
    >
      <SectionHeading heading={product} layout="split" id="content" />
      <div className="lit">
        <ConsoleDemo />
      </div>
    </Section>
  );
}
