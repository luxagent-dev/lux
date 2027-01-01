import { sharedPublishingReleased as released } from "../src/publisher-environment.ts";

// Only the isolated handler test imports this substitute for the release gate.
export let sharedPublishingReleased: boolean = released;
export function simulateRelease(enabled: boolean) {
  sharedPublishingReleased = enabled || released;
}
