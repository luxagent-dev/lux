import type { ReactNode } from "react";
import { Collapsible } from "@cloudflare/kumo/components/collapsible";
import type { Evidence, Finding } from "../src/domain.ts";
import { FindingEvidence } from "./finding-evidence.tsx";
import { StatusBadge } from "./ui.tsx";

// Agents quote code with backticks; show those spans as code, not raw marks.
function FindingText({ text }: { text: string }) {
  return text
    .split(/(`[^`\n]+`)/)
    .map((part, index) =>
      index % 2 ? <code key={index}>{part.slice(1, -1)}</code> : part,
    );
}

export function FindingContent({
  finding,
  evidence,
  evidenceExpired,
  fix,
  children,
}: {
  finding: Finding;
  evidence?: Evidence[];
  evidenceExpired?: boolean;
  /** When set, the suggested fix and this fix panel lead the report. */
  fix?: ReactNode;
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
  return (
    <div className="finding-content">
      {finding.impact ? (
        <p className="finding-impact">
          <FindingText text={finding.impact} />
        </p>
      ) : null}
      <div className="queue-facts">
        <StatusBadge value={finding.status} />
        <StatusBadge value={finding.severity} />
        {finding.resolution && finding.resolution !== "open" ? (
          <StatusBadge value={finding.resolution} />
        ) : null}
      </div>
      {fixFirst && (suggested || fix) ? (
        <div className="finding-fix-first">
          {suggested}
          {fix}
        </div>
      ) : null}
      {evidence ? (
        <FindingEvidence
          finding={finding}
          evidence={evidence}
          expired={evidenceExpired}
        />
      ) : (
        children
      )}
      <div className="finding-comparison">
        <section>
          <h3>Expected behavior</h3>
          <p>
            <FindingText text={finding.expected || "Not recorded."} />
          </p>
        </section>
        <section>
          <h3>Observed behavior</h3>
          <p>
            <FindingText text={finding.actual || "Not recorded."} />
          </p>
        </section>
      </div>
      <section>
        <h3>Steps to reproduce</h3>
        <p className="reproduction-steps">
          <FindingText text={finding.steps || "Not recorded."} />
        </p>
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
