import { workspaceApi } from "./workspace-api.ts";
import { useEffect, useState } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Link } from "@cloudflare/kumo/components/link";
import { Loader } from "@cloudflare/kumo/components/loader";
import type { Evidence } from "../src/domain.ts";
import { describeEvidence, type RequestFn } from "./model.ts";
import { Collapsible } from "./ui.tsx";

export function Facts({ items }: { items: [string, string][] }) {
  return (
    <dl className="facts">
      {items.map(([label, value]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd className={label === "Surface" ? "scope" : undefined}>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

export function JsonCodeBlock({
  label,
  value,
}: {
  label: string;
  value: unknown;
}) {
  const [copyStatus, setCopyStatus] = useState("");
  const code = JSON.stringify(value, null, 2);
  return (
    <div className="json-code-block">
      <div className="json-code-heading">
        <h3>{label}</h3>
        <Button
          variant="secondary"
          onClick={() =>
            void navigator.clipboard
              .writeText(code)
              .then(() => setCopyStatus("Copied"))
              .catch(() => setCopyStatus("Copy failed"))
          }
        >
          Copy {label.toLowerCase()}
        </Button>
        <span role="status">{copyStatus}</span>
      </div>
      <pre>{code}</pre>
    </div>
  );
}

// What one saved record holds, once its full contents are read.
export function EvidenceBody({ loaded }: { loaded: Evidence }) {
  const { screenshot: _screenshot, ...observation } = loaded.observation;
  const facts = describeEvidence(loaded);
  const contractChecks = loaded.observation.contractChecks;
  return (
    <>
      {facts.result ? <Facts items={[["Result", facts.result]]} /> : null}
      {loaded.observation.url && loaded.observation.url !== facts.target ? (
        <Facts items={[["Page", loaded.observation.url]]} />
      ) : null}
      {contractChecks?.length ? (
        <section
          className="contract-checks"
          aria-label="OpenAPI contract checks"
        >
          <h3>OpenAPI contract checks</h3>
          {contractChecks.map((check, index) => (
            <div key={`${check.source.name}-${check.source.location}-${index}`}>
              <strong>
                {check.result === "mismatch"
                  ? "Possible contract mismatch"
                  : check.result === "partial"
                    ? "Contract partly checked"
                    : "Response matches the selected contract"}
              </strong>
              {check.issues.map((issue, position) => (
                <p key={`${issue.location}-${position}`}>
                  {issue.message} Source: {check.source.name}, {issue.location}
                </p>
              ))}
              {!check.issues.length ? (
                <p>
                  Source: {check.source.name}, {check.source.location}
                </p>
              ) : null}
            </div>
          ))}
        </section>
      ) : null}
      <Collapsible.Root>
        <Collapsible.DefaultTrigger>
          Technical details
        </Collapsible.DefaultTrigger>
        <Collapsible.DefaultPanel>
          <JsonCodeBlock label="Inputs" value={loaded.action} />
          <JsonCodeBlock label="Result" value={observation} />
        </Collapsible.DefaultPanel>
      </Collapsible.Root>
      {loaded.observation.hasScreenshot ? (
        <Link
          href={workspaceApi(`/api/evidence/${loaded.id}/screenshot`)}
          target="_blank"
          rel="noopener"
        >
          View private screenshot
        </Link>
      ) : null}
    </>
  );
}

/** Reads one saved record and shows it. */
export function EvidenceRecord({
  id,
  request,
  children,
}: {
  id: string;
  request: RequestFn;
  children?: (loaded: Evidence) => React.ReactNode;
}) {
  const [state, setState] = useState<
    | { state: "loading" }
    | { state: "ready"; evidence: Evidence }
    | { state: "failed"; message: string }
  >({ state: "loading" });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let current = true;
    setState({ state: "loading" });
    request<Evidence>(`/api/evidence/${id}`)
      .then((evidence) => {
        if (current) setState({ state: "ready", evidence });
      })
      .catch((cause) => {
        if (current)
          setState({
            state: "failed",
            message:
              cause instanceof Error
                ? cause.message
                : "This record could not be loaded.",
          });
      });
    return () => {
      current = false;
    };
  }, [id, request, attempt]);
  if (state.state === "ready")
    return children ? (
      children(state.evidence)
    ) : (
      <EvidenceBody loaded={state.evidence} />
    );
  if (state.state === "failed")
    return (
      <div role="alert">
        <p className="form-error">{state.message}</p>
        <Button
          variant="secondary"
          onClick={() => setAttempt((value) => value + 1)}
        >
          Retry
        </Button>
      </div>
    );
  return (
    <div className="loading-line">
      <Loader /> Loading record…
    </div>
  );
}
