import { workspaceApi } from "./workspace-api.ts";
import { Collapsible } from "./ui.tsx";
import type { RunDiagnostics } from "../src/run-diagnostics.ts";

const stages = {
  queued: "Run queued",
  worker_started: "Worker started",
  worker_launch_requested: "Worker launch requested",
  agent_started: "Agent started",
  evidence_saved: "First evidence saved",
  verification_started: "Verification started",
  run_ended: "Run ended",
  worker_stopped: "Worker stopped",
};
const cleanupLabels = {
  pending: "Pending",
  confirmed: "Confirmed",
  not_started: "Not started",
};
export function RunDiagnosticsView({
  diagnostics,
}: {
  diagnostics: RunDiagnostics;
}) {
  const { cleanup, worker } = diagnostics;
  // The run banner and cost card already show these values above the tabs.
  const issues = diagnostics.issues.filter(
    (issue) =>
      ![
        "run_blocked",
        "run_failed",
        "cleanup_pending",
        "cost_unknown",
      ].includes(issue.code),
  );
  const facts: [string, string][] = [
    ["Cleanup", cleanupLabels[cleanup.state]],
    ...(cleanup.workerPending
      ? [["Worker removal", "Pending"] as [string, string]]
      : []),
    ["Open model sessions", String(cleanup.openSessions)],
    ...(diagnostics.sessions.creationUncertain
      ? [["Session creation", "Unconfirmed"] as [string, string]]
      : []),
    ["Resources awaiting cleanup", String(cleanup.pendingResources)],
    ...(worker?.heartbeatAt
      ? [
          ["Last heartbeat", new Date(worker.heartbeatAt).toLocaleString()] as [
            string,
            string,
          ],
        ]
      : []),
  ];
  return (
    <section className="run-diagnostics" aria-label="Run diagnostics">
      <div className="diagnostics-heading">
        <h3>Diagnostics</h3>
        <a
          href={workspaceApi(`/api/runs/${diagnostics.runId}/diagnostics`)}
          download={`lux-diagnostics-${diagnostics.runId}.json`}
        >
          Export diagnostics
        </a>
      </div>
      {issues.length ? (
        <ul className="diagnostics-issues">
          {issues.map((issue) => (
            <li key={issue.code}>
              {issue.message}
              {issue.evidenceId ? (
                <>
                  {" "}
                  <a
                    href={workspaceApi(`/api/evidence/${issue.evidenceId}`)}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    View evidence
                  </a>
                </>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      <dl className="facts">
        {facts.map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      <ol className="diagnostics-timeline" aria-label="Run stages">
        {diagnostics.timeline.map((entry, index) => (
          <li key={`${entry.stage}-${index}`}>
            <span>{stages[entry.stage]}</span>
            <time dateTime={entry.at}>
              {new Date(entry.at).toLocaleString()}
            </time>
          </li>
        ))}
      </ol>
      <Collapsible.Root>
        <Collapsible.DefaultTrigger>Correlation IDs</Collapsible.DefaultTrigger>
        <Collapsible.DefaultPanel>
          <dl className="facts diagnostics-identifiers">
            <div>
              <dt>Run</dt>
              <dd>
                <code>{diagnostics.runId}</code>
              </dd>
            </div>
            <div>
              <dt>Trace</dt>
              <dd>
                <code>{diagnostics.traceId}</code>
              </dd>
            </div>
            {worker ? (
              <>
                <div>
                  <dt>Worker attempt</dt>
                  <dd>
                    <code>{worker.attemptId}</code>
                  </dd>
                </div>
                {worker.machineId ? (
                  <div>
                    <dt>Machine</dt>
                    <dd>
                      <code>{worker.machineId}</code>
                    </dd>
                  </div>
                ) : null}
              </>
            ) : null}
          </dl>
        </Collapsible.DefaultPanel>
      </Collapsible.Root>
    </section>
  );
}
