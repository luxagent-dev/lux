import { findingVerificationLabel } from "../src/finding-reading.ts";
import type { ReactNode } from "react";
import { Collapsible } from "./ui.tsx";
import type { Evidence, Finding } from "../src/domain.ts";
import { FindingSource } from "./finding-code.tsx";
import { FindingEvidence } from "./finding-evidence.tsx";
import type { RequestFn } from "./model.ts";
import { SeverityMark } from "./severity-mark.tsx";
import { StatusBadge } from "./ui.tsx";
import { FindingText, ReproductionSteps } from "./finding-links.tsx";

// What Lux knows beyond the report itself. A bug nobody has checked again needs
// no label.
export function FindingCheck({ finding }: { finding: Finding }) {
  // Nothing was run to find a bug in a repository, so nothing was reproduced.
  const read = !!finding.sourceCode;
  if (finding.secondCheck)
    return finding.secondCheck.result === "reproduced" ? (
      <StatusBadge
        value="verified"
        label={`${read ? "Confirmed" : "Reproduced"} by a second agent`}
      />
    ) : (
      <StatusBadge
        value="warning"
        label={`A second agent couldn't ${read ? "confirm" : "reproduce"} this`}
      />
    );
  const label = findingVerificationLabel(finding);
  return label === "reported" ? null : <StatusBadge value={label} />;
}

// The result of a later check, unless the second check already said it.
export function FindingResolutionBadge({ finding }: { finding: Finding }) {
  return finding.resolution &&
    finding.resolution !== "open" &&
    (!finding.secondCheck || finding.fixRunId !== finding.secondCheck.runId) ? (
    <StatusBadge
      value={
        finding.resolution === "fixed" ? "not_reproduced" : finding.resolution
      }
    />
  ) : null;
}

function FindingBasis({ finding }: { finding: Finding }) {
  return (
    <>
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
    </>
  );
}

/** What broke: the impact, what should happen and what did. */
export function FindingOutcome({ finding }: { finding: Finding }) {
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

/** What may fix it. The fix panel follows. */
export function FindingSolution({
  finding,
  fix,
}: {
  finding: Finding;
  fix?: ReactNode;
}) {
  return (
    <div className="finding-content">
      <section className="finding-suggestion">
        <h3>Suggested fix</h3>
        <p>
          <FindingText
            text={finding.suggestedFix || "No suggested fix was saved."}
          />
        </p>
        {fix}
      </section>
      <FindingBasis finding={finding} />
    </div>
  );
}

export function FindingContent({
  request,
  finding,
  evidence,
  evidenceExpired,
  fix,
  facts = true,
  children,
}: {
  request: RequestFn;
  finding: Finding;
  evidence?: Evidence[];
  evidenceExpired?: boolean;
  /** When set, the suggested fix and this fix panel lead the report. */
  fix?: ReactNode;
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
  const saved = finding.sourceCode ? (
    <FindingSource finding={finding} request={request} />
  ) : evidence ? (
    <FindingEvidence
      finding={finding}
      evidence={evidence}
      expired={evidenceExpired}
    />
  ) : (
    children
  );
  return (
    <div className="finding-content">
      {/* A bug fixed on its pull request has no open severity to show. */}
      {facts && !(finding.pullRequest && finding.closeReason) ? (
        <div className="queue-facts">
          <FindingCheck finding={finding} />
          <SeverityMark level={finding.severity} />
          <FindingResolutionBadge finding={finding} />
        </div>
      ) : null}
      {finding.impact ? (
        <p className="finding-impact">
          <FindingText text={finding.impact} />
        </p>
      ) : null}
      {fixFirst && (suggested || fix) ? (
        <div className="finding-fix-first">
          {suggested}
          {fix}
        </div>
      ) : null}
      {saved}
      <div className="finding-comparison">
        <section className="finding-expected">
          <h3>Expected behavior</h3>
          <p>
            <FindingText text={finding.expected || "Not recorded."} />
          </p>
        </section>
        <section className="finding-observed">
          <h3>Observed behavior</h3>
          <p>
            <FindingText text={finding.actual || "Not recorded."} />
          </p>
        </section>
      </div>
      <section>
        <h3>Steps to reproduce</h3>
        <ReproductionSteps text={finding.steps} />
      </section>
      {fixFirst ? null : suggested}
      <FindingBasis finding={finding} />
    </div>
  );
}
