import { useState } from "react";
import {
  RepositoryPicker,
  type RepositoryChoice,
} from "./repository-picker.tsx";
import { leaveFor } from "./leave.ts";
import { workspaceApi } from "./workspace-api.ts";
import type { RequestFn } from "./model.ts";
/** What a workspace shows before it has an investigation. */
export function FirstInvestigation({
  request,
  open,
  canConnect,
  agentsPage,
  restarting,
}: {
  /** Only some roles may connect GitHub. Others can use what is connected. */
  canConnect: boolean;
  agentsPage?: boolean;
  restarting?: boolean;
  request: RequestFn;
  /** Opens the form, on this repository or on the choice of one. */
  open: (choice?: RepositoryChoice) => void;
}) {
  const [address, setAddress] = useState("");
  return (
    <div data-bug-feed-empty data-first-investigation>
      <RepositoryPicker
        first
        projects={[]}
        busy={false}
        error=""
        request={request}
        address={address}
        setAddress={setAddress}
        choose={open}
        connect={
          canConnect && !restarting
            ? () =>
                leaveFor(
                  workspaceApi(
                    "/api/integrations/github/start?returnTo=first-" +
                      (agentsPage ? "agents" : "findings"),
                  ),
                )
            : undefined
        }
      />
    </div>
  );
}
