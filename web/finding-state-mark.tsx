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

/** Only the inbox uses semantic marks. Custom workflow categories retain their
    meaning without assigning an icon from the spelling of an arbitrary name. */
export function InboxFindingStateMark({ state }: { state?: WorkflowState }) {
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

export function inboxStateTone(state?: WorkflowState) {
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
