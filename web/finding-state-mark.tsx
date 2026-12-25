import type { CSSProperties } from "react";
import { CheckIcon } from "./icons.tsx";
import type { FindingQueue } from "./model.ts";

type WorkflowState = FindingQueue["workflow"][number];

// Findings marked fixed whose check has not settled. They leave their workflow
// group until Lux confirms or rejects the fix.
export const CHECKING_FIX = {
  key: "checking-fix",
  name: "Checking fix",
  category: "open" as const,
};
// Open states draw a ring that fills as work moves through the workflow, so
// the list reads left to right without a legend. Done and closed states differ.
export function FindingStateMark({
  state,
  workflow,
}: {
  state?: WorkflowState;
  workflow: FindingQueue["workflow"];
}) {
  if (state?.key === CHECKING_FIX.key)
    return <span className="finding-state-mark" data-category="checking" />;
  if (state?.category === "done")
    return (
      <span className="finding-state-mark" data-category="done">
        <CheckIcon size={12} />
      </span>
    );
  const open = workflow.filter((item) => item.category === "open");
  const index = state ? open.findIndex((item) => item.key === state.key) : 0;
  const progress =
    state?.category === "canceled" || open.length < 2
      ? 0
      : Math.max(0, index) / (open.length - 1);
  const ring: CSSProperties & { "--progress": string } = {
    "--progress": `${Math.round(progress * 100)}%`,
  };
  return (
    <span
      className="finding-state-mark"
      data-category={state?.category || "open"}
      data-first={index <= 0 || undefined}
      style={ring}
    />
  );
}
