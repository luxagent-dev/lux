import * as z from "zod";
import { ensure } from "./domain.ts";
import { sortAgents } from "./agent-order.ts";
import type { Storage } from "./storage.ts";
import { initialScheduleTime } from "./schedule.ts";

export const agentOrganizationSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("archive") }).strict(),
  z.object({ action: z.literal("restore") }).strict(),
  z
    .object({ action: z.literal("move"), direction: z.enum(["up", "down"]) })
    .strict(),
]);
// State/event       Condition               Next state / effects
// Active/archive    No unfinished run       Archived; clear schedule and queued start
// Archived/archive  Always                  Unchanged
// Archived/restore  Schedule permission     Active; calculate a fresh future run time
// Active/restore    Always                  Unchanged
// Active/move       Adjacent active agent   Active; swap in the saved custom order
// Archived/move     Never                   Reject; restore first
// Transactions serialize lifecycle and run admission, including repeated calls.
export async function organizeAgent(store: Storage, id: string, raw: unknown) {
  const input = agentOrganizationSchema.parse(raw);
  return store.transaction(async () => {
    const agent = await store.get("agent", id);
    if (input.action === "archive") {
      if (agent.archivedAt) return agent;
      ensure(
        !(await store.active()).some((run) => run.agentId === id),
        "Stop the current run before archiving this agent.",
        409,
      );
      return store.update("agent", id, {
        archivedAt: new Date().toISOString(),
        nextRunAt: undefined,
        scheduleWaitingSince: undefined,
        scheduleBranchRetryAt: undefined,
        queuedStart: undefined,
        queuedStartError: undefined,
      });
    }
    if (input.action === "restore") {
      if (!agent.archivedAt) return agent;
      const restored = { ...agent, archivedAt: undefined };
      return store.update("agent", id, {
        archivedAt: undefined,
        nextRunAt: initialScheduleTime(restored),
        scheduleWaitingSince: undefined,
        scheduleBranchRetryAt: undefined,
      });
    }
    ensure(!agent.archivedAt, "Restore this agent before reordering it.", 409);
    const agents = sortAgents(await store.list("agent"), "custom", "active");
    const index = agents.findIndex((item) => item.id === id);
    const target = index + (input.direction === "up" ? -1 : 1);
    if (target < 0 || target >= agents.length) return agent;
    [agents[index], agents[target]] = [agents[target]!, agents[index]!];
    // Only changed ranks are written. The first reorder gives the existing
    // finite list stable ranks; new agents appear first until moved.
    await store.orderAgents(agents.map((item) => item.id));
    return store.get("agent", id);
  });
}
