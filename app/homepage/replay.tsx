import { replay } from "./content/site.ts";
import { ReplayPlayer } from "./islands.tsx";
import { Section, SectionHeading } from "./ui.tsx";

export function Replay() {
  return (
    <Section
      id="replay"
      label={replay.label}
      className="isolate overflow-x-clip"
    >
      <SectionHeading heading={replay} layout="left" />
      <div className="lit">
        <ReplayPlayer />
      </div>
    </Section>
  );
}
