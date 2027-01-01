// Activation requires a separate reviewed release, regardless of server settings.
export const sharedPublishingReleased = false;

// Call on a copy when the parent is the control server. Local controllers
// and test runners must also remove these names before starting any child.
export function removePublisherSettings<
  T extends Record<string, string | undefined>,
>(environment: T) {
  for (const name of Object.keys(environment))
    if (name.toUpperCase().startsWith("LUX_QA_")) delete environment[name];
  return environment;
}
