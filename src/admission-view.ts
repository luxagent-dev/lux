export const ADMISSION_REASONS = [
  "scope",
  "hosted_capacity",
  "workspace_capacity",
  "project_capacity",
  "retry",
] as const;
export type AdmissionReason = (typeof ADMISSION_REASONS)[number];
type Waiting = { reason?: AdmissionReason; waitingForAgentName?: string };
export function admissionWait(queued: Waiting) {
  switch (queued.reason) {
    case "hosted_capacity":
      return "Waiting for hosted capacity";
    case "workspace_capacity":
      return "Waiting for workspace capacity";
    case "project_capacity":
      return "Waiting for project capacity";
    case "retry":
      return "Waiting to retry the start";
    case "scope":
    case undefined:
      return `Waiting for ${queued.waitingForAgentName || "the overlapping run"} to finish`;
  }
}
export function admissionDescription(queued: Waiting) {
  return queued.reason === "retry"
    ? "Lux will retry this start. It stops after five failures."
    : !queued.reason || queued.reason === "scope"
      ? "Starts automatically after the overlapping run ends."
      : "Starts automatically when a run slot is available.";
}
