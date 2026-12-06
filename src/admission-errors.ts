import { UserError } from "./domain.ts";
import type { AdmissionReason } from "./admission-view.ts";
export type CapacityReason = Exclude<AdmissionReason, "scope" | "retry">;
export class AdmissionCapacityError extends UserError {
  reason: CapacityReason;
  constructor(reason: CapacityReason, message: string) {
    super(message, 429);
    this.reason = reason;
  }
}
