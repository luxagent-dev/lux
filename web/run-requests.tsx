import { useState } from "react";
import { Tabs } from "@cloudflare/kumo/components/tabs";
import type { Evidence } from "../src/domain.ts";
import type { RunLog } from "../src/run-logs.ts";
import { EvidenceBody } from "./evidence-detail.tsx";

function display(value: unknown) {
  return typeof value === "string" ? value : JSON.stringify(value, null, 2);
}

// Use only fields returned by the evidence endpoint. Never reconstruct a URL
// from the action, which may contain a query string.
export function RequestBody({
  loaded,
  log,
}: {
  loaded: Evidence;
  log: RunLog;
}) {
  const { action, observation } = loaded;
  const [selected, setSelected] = useState("");
  const parts: Record<string, string> = {};
  if (observation.body) parts.Response = observation.body;
  const address = [log.verb, (log.host || "") + (log.path || "")]
    .filter(Boolean)
    .join(" ");
  if (address || action.body != null)
    parts.Request = [address, display(action.body)].filter(Boolean).join("\n");
  const headers = [
    ["Request", action.headers],
    ["Response", observation.headers],
  ].flatMap(([name, value]) =>
    value && typeof value === "object" && Object.keys(value).length
      ? [name + "\n" + display(value)]
      : [],
  );
  if (headers.length) parts.Headers = headers.join("\n\n");
  const labels = Object.keys(parts);
  const current = selected || labels[0];
  return (
    <>
      {current ? (
        <div className="request-body">
          {labels.length > 1 ? (
            <Tabs
              variant="underline"
              tabs={labels.map((label) => ({ label, value: label }))}
              value={current}
              onValueChange={setSelected}
            />
          ) : (
            <strong>{current}</strong>
          )}
          <pre>{parts[current]}</pre>
          {current === "Response" && observation.bodyTruncated === true ? (
            <span className="sub">Response truncated</span>
          ) : null}
        </div>
      ) : null}
      <EvidenceBody loaded={loaded} />
    </>
  );
}
