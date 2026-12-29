import { leaveFor } from "./leave.ts";
import { workspaceApi } from "./workspace-api.ts";

export const connectGithub = (agentsPage = false) =>
  leaveFor(
    workspaceApi(
      "/api/integrations/github/start?returnTo=repositories" +
        (agentsPage ? "-agents" : ""),
    ),
  );
