import { leaveFor } from "./leave.ts";
import { workspaceApi } from "./workspace-api.ts";

export const connectGithub = () =>
  leaveFor(
    workspaceApi("/api/integrations/github/start?returnTo=repositories"),
  );
