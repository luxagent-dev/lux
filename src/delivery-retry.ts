// Outbound deliveries retry after these delays, then stop. The wait after
// failed attempt n is DELIVERY_RETRY_SECONDS[n-1]; attempt DELIVERY_ATTEMPTS
// is the last one, so its failure is final.
export const DELIVERY_RETRY_SECONDS = [60, 300, 1800, 7200, 21600];
export const DELIVERY_ATTEMPTS = DELIVERY_RETRY_SECONDS.length;
export function deliveryRetrySeconds(attempts: number) {
  return DELIVERY_RETRY_SECONDS[
    Math.min(Math.max(attempts, 1), DELIVERY_ATTEMPTS) - 1
  ]!;
}
