import {
  CheckIcon,
  CloseIcon,
  InboxIcon,
  LinkIcon,
  ScheduleIcon,
  StateIcon,
  WrenchIcon,
} from "./icons.tsx";
import type { FindingQueue } from "./model.ts";

type WorkflowState = FindingQueue["workflow"][number];

// Findings marked fixed whose check has not settled, until Lux confirms or
// rejects the fix.
export const CHECKING_FIX = {
  key: "checking-fix",
  name: "Checking fix",
  category: "open" as const,
};

export function FindingStateMark({ state }: { state?: WorkflowState }) {
  return (
    <span
      className="finding-workflow-mark"
      data-tone={stateTone(state)}
      aria-hidden="true"
    >
      <StateGlyph state={state} />
    </span>
  );
}

function StateGlyph({ state }: { state?: WorkflowState }) {
  if (state?.key === CHECKING_FIX.key)
    return <span className="finding-workflow-checking" aria-hidden="true" />;
  if (state?.category === "done") return <CheckIcon />;
  if (state?.category === "canceled") {
    if (state.key === "invalid") return <CloseIcon />;
    if (state.key === "duplicate") return <LinkIcon />;
    return <StateIcon state="closed" />;
  }
  if (state?.key === "triage") return <InboxIcon />;
  if (state?.key === "planned") return <ScheduleIcon />;
  if (state?.key === "in_progress") return <WrenchIcon />;
  return <StateIcon state="open" />;
}

function stateTone(state?: WorkflowState) {
  if (
    state?.key === CHECKING_FIX.key ||
    (state?.key === "in_progress" && state.category === "open")
  )
    return "active";
  if (state?.category === "done") return "fixed";
  if (state?.key === "invalid" && state.category === "canceled")
    return "invalid";
  return "neutral";
}
