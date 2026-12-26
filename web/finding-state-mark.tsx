import { StateIcon } from "./icons.tsx";
import type { FindingQueue } from "./model.ts";

type WorkflowState = FindingQueue["workflow"][number];

// Findings marked fixed whose check has not settled, until Lux confirms or
// rejects the fix.
export const CHECKING_FIX = {
  key: "checking-fix",
  name: "Checking fix",
  category: "open" as const,
};

/** A workflow state as one small mark. The later half of the open states
    counts as work under way. */
export function FindingStateMark({
  state,
  workflow,
}: {
  state?: WorkflowState;
  workflow: FindingQueue["workflow"];
}) {
  if (state?.key === CHECKING_FIX.key) return <StateIcon state="checking" />;
  if (state?.category === "done") return <StateIcon state="done" />;
  if (state?.category === "canceled") return <StateIcon state="closed" />;
  const open = workflow.filter((item) => item.category === "open");
  const index = open.findIndex((item) => item.key === state?.key);
  return (
    <StateIcon state={index > (open.length - 1) / 2 ? "started" : "open"} />
  );
}
