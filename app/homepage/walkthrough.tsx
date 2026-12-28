import { TextLink } from "./action-link.tsx";
import { walk } from "./content/site.ts";
import { WalkthroughPlayer } from "./islands.tsx";
import { Section, SectionHeading } from "./ui.tsx";

export function Walkthrough() {
  return (
    <Section
      id="walkthrough"
      label={walk.label}
      className="isolate overflow-x-clip"
    >
      <SectionHeading heading={walk} layout="left" />
      <div className="lit">
        <WalkthroughPlayer />
      </div>
      <div className="mt-8">
        <TextLink to={walk.real} />
      </div>
    </Section>
  );
}
