import { findingTeamPath } from "./early-reads.ts";
import type { RequestFn } from "./model.ts";

export type FindingTeam = {
  members: { userId: string; email: string; role: string }[];
};

const reading = new Map<string, Promise<FindingTeam>>();

/**
 * The people a finding can be assigned to. The list and the finding open beside
 * it ask at the same moment, so they share one read. Nothing is kept once it
 * answers: the next reader asks again.
 */
export function readFindingTeam(request: RequestFn, workspaceOwner: string) {
  const url = findingTeamPath(workspaceOwner);
  const current = reading.get(url);
  if (current) return current;
  const read = request<FindingTeam>(url).finally(() => reading.delete(url));
  reading.set(url, read);
  return read;
}
