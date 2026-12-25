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
          <figcaption className="finding-evidence-caption">
            <span>Saved screenshot</span>
            <Link
              href={`/api/evidence/${item.id}/screenshot`}
              target="_blank"
              rel="noopener"
            >
              View capture
            </Link>
          </figcaption>
          <div className="finding-evidence-ground">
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
          </div>
        </>
      ) : (
        <>
          <figcaption className="finding-evidence-caption">
            Saved evidence
          </figcaption>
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

const hasScreenshot = (item: Evidence) =>
  !!(item.observation.hasScreenshot || item.observation.screenshot);

// Every saved screenshot of a reproduction: one large, the rest as thumbnails.
export function EvidenceGallery({
  evidence,
  title,
  expired = false,
}: {
  evidence: Evidence[];
  title: string;
  expired?: boolean;
}) {
  // Saved order is not capture order; number the frames as they happened.
  const shots = evidence
    .filter(hasScreenshot)
    .toSorted((a, b) => a.createdAt.localeCompare(b.createdAt));
  const [index, setIndex] = useState(0);
  const [failed, setFailed] = useState<string[]>([]);
  if (expired || !shots.length)
    return (
      <FindingEvidence
        finding={{ title, evidenceIds: evidence.map((item) => item.id) }}
        evidence={evidence}
        expired={expired}
      />
    );
  const current = shots[Math.min(index, shots.length - 1)]!;
  const src = (item: Evidence) => `/api/evidence/${item.id}/screenshot`;
  const url =
    typeof current.observation.url === "string" ? current.observation.url : "";
  return (
    <figure className="evidence-gallery">
      <figcaption>
        <span>{url ? <code>{url}</code> : "Saved screenshot"}</span>
        <Link href={src(current)} target="_blank" rel="noopener">
          Open full size
        </Link>
      </figcaption>
      {failed.includes(current.id) ? (
        <p role="status" className="evidence-gallery-missing">
          Screenshot unavailable.
        </p>
      ) : (
        <img
          key={current.id}
          src={src(current)}
          alt={`Screenshot ${index + 1} of ${shots.length} for ${title}`}
          onError={() => setFailed((ids) => [...ids, current.id])}
        />
      )}
      {shots.length > 1 ? (
        <div className="evidence-gallery-thumbs">
          {shots.map((item, i) => (
            // design-system: native button: each thumbnail stacks a screenshot over its label.
            <button
              key={item.id}
              type="button"
              aria-pressed={item.id === current.id}
              onClick={() => setIndex(i)}
            >
              <img src={src(item)} alt="" loading="lazy" />
              <span>
                {i + 1}. {describeEvidence(item).action}
              </span>
            </button>
          ))}
        </div>
      ) : null}
    </figure>
  );
}
