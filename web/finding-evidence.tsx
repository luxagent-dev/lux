import { useState } from "react";
import { Link } from "@cloudflare/kumo/components/link";
import type { Evidence, Finding } from "../src/domain.ts";
import { describeEvidence } from "./model.ts";

// The finding's screenshot when it has one, else its first saved record.
export function findingEvidenceItem(
  finding: Pick<Finding, "evidenceIds">,
  evidence: Evidence[],
) {
  const linked = evidence.filter((item) =>
    finding.evidenceIds.includes(item.id),
  );
  return (
    linked.find(
      (record) =>
        record.observation.hasScreenshot || record.observation.screenshot,
    ) || linked[0]
  );
}

export function FindingEvidence({
  finding,
  evidence,
  expired = false,
}: {
  finding: Pick<Finding, "title" | "evidenceIds">;
  evidence: Evidence[];
  expired?: boolean;
}) {
  const item = findingEvidenceItem(finding, evidence);
  if (expired || !item)
    return (
      <p className="hint">
        {expired ? "Evidence expired." : "No saved evidence."}
      </p>
    );
  return <EvidencePreview key={item.id} item={item} title={finding.title} />;
}

function EvidencePreview({ item, title }: { item: Evidence; title: string }) {
  const [unavailable, setUnavailable] = useState(false);
  const screenshot =
    item.observation.hasScreenshot || item.observation.screenshot;
  const facts = describeEvidence(item);
  return (
    <figure className="finding-evidence-preview">
      {screenshot ? (
        <>
          <figcaption>
            <span>Saved screenshot</span>
            <Link
              href={`/api/evidence/${item.id}/screenshot`}
              target="_blank"
              rel="noopener"
            >
              View capture
            </Link>
          </figcaption>
          {unavailable ? (
            <p role="status">Screenshot unavailable.</p>
          ) : (
            <img
              src={`/api/evidence/${item.id}/screenshot`}
              alt={`Saved evidence for ${title}`}
              loading="lazy"
              onError={() => setUnavailable(true)}
            />
          )}
        </>
      ) : (
        <>
          <figcaption>Saved evidence</figcaption>
          <p>
            {facts.action}{" "}
            {facts.target === "Target not saved" ? "" : facts.target}
          </p>
          {facts.result ? <p>{facts.result}</p> : null}
        </>
      )}
    </figure>
  );
}
