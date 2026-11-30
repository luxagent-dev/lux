import { z } from "zod";
import type { Agent } from "./domain.ts";
export const agentSortSchema = z.enum(["custom", "newest", "oldest", "name"]);
export const agentStatusSchema = z.enum(["active", "archived", "all"]);
export type AgentSort = z.infer<typeof agentSortSchema>;
export type AgentStatus = z.infer<typeof agentStatusSchema>;
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
export function sortAgents<
  T extends Pick<
    Agent,
    "id" | "name" | "createdAt" | "listOrder" | "archivedAt"
  >,
>(agents: T[], sort: AgentSort = "newest", status: AgentStatus = "all") {
  return agents
    .filter(
      (agent) =>
        status === "all" ||
        Boolean(agent.archivedAt) === (status === "archived"),
    )
    .sort((a, b) => {
      const recent = compare(b.createdAt, a.createdAt) || compare(b.id, a.id);
      if (sort === "oldest") return -recent;
      if (sort === "name")
        return compare(a.name.toLowerCase(), b.name.toLowerCase()) || recent;
      return (
        (sort === "custom" ? (a.listOrder ?? 0) - (b.listOrder ?? 0) : 0) ||
        recent
      );
    });
}
