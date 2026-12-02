import type { Storage } from "./storage.ts";
import { nativeExecution, prepareNativeFix } from "./native-execution.ts";
import { prepareFix } from "./fix-check.ts";
import { verificationMinutesSchema } from "./verification-settings.ts";

// A review and its admission use this same effective limit. Per-check choice ->
// agent default -> account default -> the agent's normal run limit. Only the new
// check snapshot changes; original observations and active runs stay unchanged.
export async function prepareVerification(
  store: Storage,
  findingId: string,
  defaults: { verificationMaxMinutes?: number } = {},
  minutes?: number,
) {
  const finding = await store.get("finding", findingId);
  const source = await store.get("run", finding.runId);
  const prepared = await (nativeExecution(source)
    ? prepareNativeFix(store, findingId)
    : prepareFix(store, findingId));
  const agent = await store.get("agent", source.agentId);
  prepared.snapshot.agent.maxMinutes = verificationMinutesSchema.parse(
    minutes ??
      agent.verificationMaxMinutes ??
      defaults.verificationMaxMinutes ??
      agent.maxMinutes,
  );
  return prepared;
}
