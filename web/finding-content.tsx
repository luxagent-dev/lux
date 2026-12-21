import { findingVerificationLabel } from "../src/finding-reading.ts";
import type { ReactNode } from "react";
import { Collapsible } from "./ui.tsx";
import type { Evidence, Finding } from "../src/domain.ts";
import { FindingEvidence } from "./finding-evidence.tsx";
import { StatusBadge } from "./ui.tsx";
import { FindingText, ReproductionSteps } from "./finding-links.tsx";

// What Lux knows beyond the report itself. A bug nobody has checked again needs
// no label.
export function FindingCheck({ finding }: { finding: Finding }) {
  if (finding.secondCheck)
    return finding.secondCheck.result === "reproduced" ? (
      <StatusBadge value="verified" label="Reproduced by a second agent" />
    ) : (
      <StatusBadge
        value="warning"
        label="A second agent couldn't reproduce this"
      />
    );
  const label = findingVerificationLabel(finding);
  return label === "reported" ? null : <StatusBadge value={label} />;
}

export function FindingContent({
  finding,
  evidence,
  evidenceExpired,
  fix,
  rows,
  facts = true,
  children,
}: {
  finding: Finding;
  evidence?: Evidence[];
  evidenceExpired?: boolean;
  /** When set, the suggested fix and this fix panel lead the report. */
  fix?: ReactNode;
  /** Label beside text, one row per part of the report. The fix sits elsewhere. */
  rows?: boolean;
  /** Hide the status and severity badges when the caller shows them. */
  facts?: boolean;
  children?: ReactNode;
}) {
  const fixFirst = fix !== undefined;
  const suggested = finding.suggestedFix ? (
    <section>
      <h3>Suggested fix</h3>
      <p>
        <FindingText text={finding.suggestedFix} />
      </p>
    </section>
  ) : null;
  const saved = evidence ? (
    <FindingEvidence
      finding={finding}
      evidence={evidence}
      expired={evidenceExpired}
    />
  ) : (
    children
  );
  return (
    <div className={rows ? "finding-content finding-rows" : "finding-content"}>
      {/* A bug fixed on its pull request has no open severity to show. */}
      {facts && !(finding.pullRequest && finding.closeReason) ? (
        <div className="queue-facts">
          <FindingCheck finding={finding} />
          <StatusBadge value={finding.severity} />
          {/* The second check already says this until a later check runs. */}
          {finding.resolution &&
          finding.resolution !== "open" &&
          (!finding.secondCheck ||
            finding.fixRunId !== finding.secondCheck.runId) ? (
            <StatusBadge
              value={
                finding.resolution === "fixed"
                  ? "not_reproduced"
                  : finding.resolution
              }
            />
          ) : null}
        </div>
      ) : null}
      {finding.impact ? (
        rows ? (
          <section>
            <h3>Impact</h3>
            <p className="finding-impact">
              <FindingText text={finding.impact} />
            </p>
          </section>
        ) : (
          <p className="finding-impact">
            <FindingText text={finding.impact} />
          </p>
        )
      ) : null}
      {fixFirst && (suggested || fix) ? (
        <div className="finding-fix-first">
          {suggested}
          {fix}
        </div>
      ) : null}
      {rows ? null : saved}
      <div className="finding-comparison">
        <section className="finding-expected">
          <h3>{rows ? "Expected" : "Expected behavior"}</h3>
          <p>
            <FindingText text={finding.expected || "Not recorded."} />
          </p>
        </section>
        <section className="finding-observed">
          <h3>{rows ? "Happened" : "Observed behavior"}</h3>
          <p>
            <FindingText text={finding.actual || "Not recorded."} />
          </p>
        </section>
      </div>
      <section>
        <h3>{rows ? "Steps" : "Steps to reproduce"}</h3>
        <ReproductionSteps text={finding.steps} />
      </section>
      {fixFirst ? null : suggested}
      {finding.verification ? (
        <section>
          <h3>Verification</h3>
          <p>
            <FindingText text={finding.verification} />
          </p>
        </section>
      ) : null}
      {finding.basis ? (
        <Collapsible.Root>
          <Collapsible.DefaultTrigger>
            Supporting rationale
          </Collapsible.DefaultTrigger>
          <Collapsible.DefaultPanel>
            <p>
              <FindingText text={finding.basis} />
            </p>
          </Collapsible.DefaultPanel>
        </Collapsible.Root>
      ) : null}
    </div>
  );
}
