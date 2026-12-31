import type { Finding } from "../src/domain.ts";
import { FindingText, ReproductionSteps } from "./finding-links.tsx";

/** What broke: the impact, what should happen and what did. */
export function FindingOutcome({
  finding,
}: {
  finding: Pick<Finding, "impact" | "expected" | "actual" | "steps">;
}) {
  return (
    <div className="finding-content">
      <section>
        <h3>Impact</h3>
        <p className="finding-impact">
          <FindingText text={finding.impact || "Impact not recorded."} />
        </p>
      </section>
      <div className="finding-comparison">
        <section className="finding-expected">
          <h3>Expected</h3>
          <p>
            <FindingText text={finding.expected || "Not recorded."} />
          </p>
        </section>
        <section className="finding-observed">
          <h3>Happened</h3>
          <p>
            <FindingText text={finding.actual || "Not recorded."} />
          </p>
        </section>
      </div>
      <section>
        <h3>Steps to reproduce</h3>
        <ReproductionSteps text={finding.steps} />
      </section>
    </div>
  );
}
