import type { Storage } from "./storage.ts";
import { nativeExecution, prepareNativeFix } from "./native-execution.ts";
import { prepareFix } from "./fix-check.ts";
import { allSettled } from "./settled.ts";
import { verificationMinutesSchema } from "./verification-settings.ts";

// A review and its admission use this same effective limit. Per-check choice ->
// agent default -> account default -> the agent's normal run limit. Only the new
// check snapshot changes; original observations and active runs stay unchanged.
export async function prepareVerification(
  store: Storage,
  findingId: string,
  limits:
    | { verificationMaxMinutes?: number }
    | Promise<{ verificationMaxMinutes?: number }> = {},
  minutes?: number,
) {
  const [finding, defaults] = await Promise.all([
    store.get("finding", findingId),
    limits,
  ]);
  const source = await store.get("run", finding.runId);
  const prepare = async () =>
    nativeExecution(source)
      ? prepareNativeFix(store, findingId, { occurrence: finding, source })
      : prepareFix(store, findingId);
  const currentAgent = async () => store.get("agent", source.agentId);
  // What is wrong with the finding is reported before a missing agent.
  const [prepared, agent] = await allSettled([prepare(), currentAgent()]);
  prepared.snapshot.agent.maxMinutes = verificationMinutesSchema.parse(
    minutes ??
      agent.verificationMaxMinutes ??
      defaults.verificationMaxMinutes ??
      agent.maxMinutes,
  );
  return prepared;
}
