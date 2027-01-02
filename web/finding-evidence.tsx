import { findingLogPath, keptPagesOf } from "./early-reads.ts";
import { workspaceApi } from "./workspace-api.ts";
import { useEffect, useState } from "react";
import { Link } from "@cloudflare/kumo/components/link";
import type { Evidence, Finding } from "../src/domain.ts";
import { Button } from "./arc/button.tsx";
import { Pending, Placeholder } from "./loading.tsx";
import { date, describeEvidence, timeOfDay, type RequestFn } from "./model.ts";
import { RUN_LOG_KINDS, runLogHref } from "./run-logs.tsx";
import type { RunLogPage } from "../src/run-logs.ts";
import { runLogStatus } from "../src/run-log-status.ts";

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
  caption,
  expired = false,
}: {
  finding: Pick<Finding, "title" | "evidenceIds">;
  evidence: Evidence[];
  caption?: string;
  expired?: boolean;
}) {
  const item = findingEvidenceItem(finding, evidence);
  if (expired || !item)
    return (
      <p className="hint">
        {expired ? "Evidence expired." : "No saved evidence."}
      </p>
    );
  return (
    <EvidencePreview
      caption={caption}
      key={item.id}
      item={item}
      title={finding.title}
    />
  );
}

function EvidencePreview({
  item,
  title,
  caption,
}: {
  item: Evidence;
  title: string;
  caption?: string;
}) {
  const [unavailable, setUnavailable] = useState(false);
  const screenshot =
    item.observation.hasScreenshot || item.observation.screenshot;
  const facts = describeEvidence(item);
  return (
    <figure className="finding-evidence-preview">
      {screenshot ? (
        <>
          <figcaption className="finding-evidence-caption">
            <span>{caption ?? "Saved screenshot"}</span>
            <Link
              href={workspaceApi(`/api/evidence/${item.id}/screenshot`)}
              target="_blank"
              rel="noopener"
            >
              {caption ? `Open ${caption.toLowerCase()}` : "View capture"}
            </Link>
          </figcaption>
          <div className="finding-evidence-ground">
            {unavailable ? (
              <p role="status">Screenshot unavailable.</p>
            ) : (
              <img
                src={workspaceApi(`/api/evidence/${item.id}/screenshot`)}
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
  const src = (item: Evidence) =>
    workspaceApi(`/api/evidence/${item.id}/screenshot`);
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

/** The records a finding cites, one quiet line each. A row opens its record. */
export function FindingLog({
  finding,
  request,
}: {
  finding: Pick<Finding, "id" | "runId">;
  request: RequestFn;
}) {
  const { id, runId } = finding;
  // What was read before shows while it is read again.
  const [page, setPage] = useState(() =>
    keptPagesOf(request).get<RunLogPage>(findingLogPath(runId, id)),
  );
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    const load = async () => {
      setError("");
      try {
        const path = findingLogPath(runId, id);
        const keep = keptPagesOf(request).reading();
        const next = await request<RunLogPage>(path);
        if (!live) return;
        keep(path, next);
        setPage(next);
      } catch (cause) {
        if (live)
          setError(
            cause instanceof Error
              ? cause.message
              : "The records could not be loaded.",
          );
      }
    };
    void load();
    return () => {
      live = false;
    };
  }, [id, runId, request, attempt]);
  if (error)
    return (
      <div className="finding-retry" role="alert">
        <p>{error}</p>
        <Button size="sm" onClick={() => setAttempt((value) => value + 1)}>
          Retry
        </Button>
      </div>
    );
  if (!page)
    return (
      <Pending label="Loading records" className="finding-log">
        {["46%", "38%"].map((width) => (
          <div className="finding-log-row" key={width}>
            <Placeholder width={48} />
            <Placeholder width={72} />
            <Placeholder width={width} />
          </div>
        ))}
      </Pending>
    );
  if (!page.logs.length)
    return (
      <p className="hint">
        {page.total
          ? "No records are linked to this finding."
          : "No records were saved from this run."}
      </p>
    );
  return (
    <ul className="finding-log">
      {page.logs.map((log) => {
        const { icon: Icon, label } = RUN_LOG_KINDS[log.type];
        const status = runLogStatus(log.status);
        return (
          <li key={log.id}>
            <a
              className="finding-log-row"
              href={runLogHref(runId, id, log.id)}
              data-bad={status === "4xx" || status === "5xx" ? true : undefined}
            >
              <time
                className="finding-log-time"
                dateTime={log.at}
                title={date(log.at)}
              >
                {timeOfDay(log.at)}
              </time>
              <span className="finding-log-kind" role="img" aria-label={label}>
                <Icon />
                <span>{label}</span>
              </span>
              <span className="finding-log-what">
                {[log.verb, log.path || log.target].filter(Boolean).join(" ")}
              </span>
              <span className="finding-log-result">{log.status}</span>
            </a>
          </li>
        );
      })}
    </ul>
  );
}
