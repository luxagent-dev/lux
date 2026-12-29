import { product } from "./content/site.ts";
import { ConsoleDemo } from "./islands.tsx";
import { SectionHeading } from "./ui.tsx";

export function Console() {
  return (
    // No line above it: the hero runs into it. A link to it stops early, so it stays clear of the nav.
    <section
      id="product"
      aria-label="Product"
      className="isolate scroll-mt-10 overflow-x-clip pb-20 pt-10 lg:scroll-mt-12 lg:pb-[7.5rem] lg:pt-[4.5rem]"
    >
      <div className="wide">
        <SectionHeading
          heading={product}
          layout="left"
          className="wide-title mb-10 lg:mb-14"
        />
        <div
          id="content"
          tabIndex={-1}
          className="lit console-large outline-none"
        >
          <ConsoleDemo />
        </div>
      </div>
    </section>
  );
}
