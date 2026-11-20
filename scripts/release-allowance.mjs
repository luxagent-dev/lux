import assert from "node:assert/strict";
export function requireAcceptanceAllowance(
  value = process.env.LUX_RELEASE_ACCEPTANCE_ALLOWANCE_CENTS,
) {
  assert(
    typeof value === "string" && /^[0-9]+$/.test(value),
    "Set an approved LUX_RELEASE_ACCEPTANCE_ALLOWANCE_CENTS before paid production acceptance.",
  );
  const cents = Number(value);
  assert(
    Number.isSafeInteger(cents) && cents >= 10,
    "Production acceptance requires an approved allowance of at least 10 cents.",
  );
  return cents;
}

// Admission is derived from operator configuration, never a second stored flag.
// Held -> ready only when the hold is cleared and an allowance is configured.
/** @param {{QUEUE_PRODUCTION_HOLD?:string,QUEUE_ACCEPTANCE_ALLOWANCE_CENTS?:string}} env */
export function releaseAdmission(env = process.env) {
  if (env.QUEUE_PRODUCTION_HOLD === "true")
    return {
      state: "held",
      reason: "Production is on hold (QUEUE_PRODUCTION_HOLD=true).",
    };
  try {
    return {
      state: "ready",
      allowanceCents: requireAcceptanceAllowance(
        env.QUEUE_ACCEPTANCE_ALLOWANCE_CENTS || "",
      ),
    };
  } catch (error) {
    return { state: "held", reason: error.message };
  }
}
