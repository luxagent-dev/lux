export function isFindingSnoozed(
  finding: { snoozedUntil?: string },
  now = Date.now(),
) {
  return !!finding.snoozedUntil && Date.parse(finding.snoozedUntil) > now;
}
