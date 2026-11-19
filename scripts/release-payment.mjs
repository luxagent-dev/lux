import assert from "node:assert/strict";
export function releasePaymentMethod() {
  const method = process.env.LUX_RELEASE_PAYMENT_METHOD || "customer_key";
  assert(
    ["customer_key", "prepaid"].includes(method),
    "Invalid release payment method.",
  );
  return method;
}
