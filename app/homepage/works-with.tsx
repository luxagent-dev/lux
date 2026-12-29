import { codingAgents } from "./content/site.ts";

/**
 * One quiet row between the hero and the findings page. Only names: the brand rules of these
 * companies do not allow their marks in our gray, or beside a name.
 */
export function WorksWith() {
  return (
    <div className="wide flex flex-col items-center justify-center gap-x-12 gap-y-3 pt-12 font-ui text-[1.0625rem] leading-6 text-[#858585] lg:flex-row lg:pt-16">
      <p id="works-with">Works with</p>
      <ul
        aria-labelledby="works-with"
        className="flex flex-wrap justify-center gap-x-6 gap-y-2 font-medium sm:gap-x-8 lg:gap-x-12"
      >
        {codingAgents.map((name) => (
          <li key={name} className="whitespace-nowrap">
            {name}
          </li>
        ))}
      </ul>
    </div>
  );
}
