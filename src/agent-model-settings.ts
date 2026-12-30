import { isDeepStrictEqual } from "node:util";
import { agentSchema } from "./domain.ts";
import type { Agent, AgentInput } from "./domain.ts";

// These choices belong to future runs. Existing runs own their snapshot, model,
// key revision and prices; saving this choice must not reset schedule state.
export function futureModelSettings(current: Agent, input: AgentInput) {
  const {
    model: _model,
    providerKeyId: _key,
    schedulePaymentMethod: _payment,
    ...before
  } = agentSchema.parse(current);
  const {
    model,
    providerKeyId,
    schedulePaymentMethod = current.schedulePaymentMethod,
    ...after
  } = input;
  return isDeepStrictEqual(before, after)
    ? { model, providerKeyId, schedulePaymentMethod }
    : undefined;
}
