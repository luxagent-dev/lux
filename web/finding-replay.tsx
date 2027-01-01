import { useCallback } from "react";
import type { Finding } from "../src/domain.ts";
import type { PreviewCheckDetail } from "../src/preview-checks.ts";
import { usePolled } from "./check-page.tsx";
import { CheckStage } from "./check-stage.tsx";
import type { RequestFn } from "./model.ts";

// A bug found on a pull request: the test that found it, step by step.
export function FindingReplay({
  finding,
  request,
}: {
  finding: Pick<Finding, "id" | "runId" | "pullRequest">;
  request: RequestFn;
}) {
  const { runId } = finding;
  const load = useCallback(
    () =>
      request<PreviewCheckDetail>(
        `/api/deployments/github/preview-checks/${runId}`,
      ),
    [runId, request],
  );
  const { value } = usePolled(request, `test:${runId}`, load, () => undefined);
  const bug = value?.bugs.find((item) => item.id === finding.id);
  const { number, repository, url } = finding.pullRequest!;
  return (
    <div className="finding-replay">
      <p className="finding-decision">
        {bug?.fixed
          ? `Fixed in ${bug.fixed.sha.slice(0, 7)} on `
          : "Found on the preview of "}
        <a
          className="pull-request-link"
          href={url}
          target="_blank"
          rel="noopener noreferrer"
        >
          {repository} #{number}
        </a>
        .{" "}
        <a className="pull-request-link" href={`#check/${runId}`}>
          Open test
        </a>
      </p>
      {bug?.pictures.length ? (
        <CheckStage bug pictures={bug.pictures} fixed={bug.fixed?.picture} />
      ) : null}
    </div>
  );
}
