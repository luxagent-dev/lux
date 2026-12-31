import { workspaceApi } from "./workspace-api.ts";
import { findingVerificationLabel } from "../src/finding-reading.ts";
import type { ReactNode } from "react";
import { Collapsible } from "./ui.tsx";
import type { Evidence, Finding } from "../src/domain.ts";
import { FindingSource } from "./finding-code.tsx";
import {
  EvidenceGallery,
  FindingEvidence,
  FindingLog,
} from "./finding-evidence.tsx";
import { Link } from "@cloudflare/kumo/components/link";
import { runLogHref } from "./run-logs.tsx";
import { clock } from "./run-log-timeline.tsx";
import { describeEvidence, type RequestFn } from "./model.ts";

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
}: {
  request: RequestFn;
  finding: Finding;
  evidence: Evidence[];
  evidenceExpired?: boolean;
}) {
  const linked = evidence
    .filter((item) => finding.evidenceIds.includes(item.id))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const shots = linked.filter(
    (item) => item.observation.hasScreenshot || item.observation.screenshot,
  );
  const requests = linked.filter(
    (item) => item.kind === "http" || item.kind === "browser_network",
  );
  const recording = linked.some(
    (item) => item.observation.hasRecording || item.observation.recording,
  );
  return (
    <div className="finding-content">
      {finding.impact ? (
        <p className="finding-impact">
          <FindingText text={finding.impact} />
        </p>
      ) : null}
      {evidenceExpired && finding.evidenceIds.length ? (
        <p className="hint">Evidence expired.</p>
      ) : (
        <>
          {recording ? (
            <video
              controls
              playsInline
              preload="metadata"
              aria-label={`Recording of ${finding.title}`}
              src={workspaceApi(`/api/findings/${finding.id}/recording`)}
            />
          ) : null}
          {shots.length === 2 ? (
            <div className="run-shot-pair">
              {shots.map((item, index) => (
                <FindingEvidence
                  caption={`Capture ${index + 1}`}
                  key={item.id}
                  finding={{ title: finding.title, evidenceIds: [item.id] }}
                  evidence={[item]}
                />
              ))}
            </div>
          ) : shots.length > 2 ? (
            <EvidenceGallery evidence={shots} title={finding.title} />
          ) : !shots.length && !recording && requests.length > 1 ? (
            <section className="run-requests">
              <h3>
                Requests (
                {requests.length > 5
                  ? `5 of ${requests.length}`
                  : requests.length}
                )
              </h3>
              {requests.slice(0, 5).map((item, index) => {
                const facts = describeEvidence(item);
                return (
                  <div key={item.id}>
                    <span>
                      <Link
                        href={runLogHref(finding.runId, finding.id, item.id)}
                        aria-label={`Open request ${index + 1}, record ${item.id}`}
                      >
                        #{index + 1} · {item.id.slice(0, 8)}
                      </Link>
                      <time dateTime={item.createdAt}>
                        {clock(item.createdAt)}
                      </time>
                    </span>
                    <span>
                      {facts.action}{" "}
                      {facts.target === "Target not saved" ? "" : facts.target}
                    </span>
                    <span>{facts.result}</span>
                  </div>
                );
              })}
            </section>
          ) : linked.length && (!recording || shots.length) ? (
            <FindingEvidence finding={finding} evidence={linked} />
          ) : null}
        </>
      )}
      {finding.steps ? (
        <section>
          <h3>Steps to reproduce</h3>
          <ReproductionSteps text={finding.steps} />
        </section>
      ) : null}
      {finding.expected || finding.actual ? (
        <div className="finding-comparison">
          {finding.expected ? (
            <section className="finding-expected">
              <h3>Expected</h3>
              <p>
                <FindingText text={finding.expected} />
              </p>
            </section>
          ) : null}
          {finding.actual ? (
            <section className="finding-observed">
              <h3>Observed</h3>
              <p>
                <FindingText text={finding.actual} />
              </p>
            </section>
          ) : null}
        </div>
      ) : null}
      {finding.sourceCode || finding.rootCause ? (
        <FindingSource finding={finding} request={request} />
      ) : null}
      {finding.suggestedFix ? (
        <section>
          <h3>Suggested fix</h3>
          <p>
            <FindingText text={finding.suggestedFix} />
          </p>
        </section>
      ) : null}
      <FindingBasis finding={finding} />
      {!evidenceExpired && linked.length ? (
        <Collapsible.Root>
          <Collapsible.DefaultTrigger>Logs</Collapsible.DefaultTrigger>
          <Collapsible.DefaultPanel>
            <FindingLog finding={finding} request={request} />
          </Collapsible.DefaultPanel>
        </Collapsible.Root>
      ) : null}
    </div>
  );
}
