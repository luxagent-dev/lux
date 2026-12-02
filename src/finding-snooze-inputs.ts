import { z } from "zod";
export const snoozedUntilSchema = z.iso.datetime({ offset: true }).nullable();
export function isFindingSnoozed(
  finding: { snoozedUntil?: string },
  now = Date.now(),
) {
  return !!finding.snoozedUntil && Date.parse(finding.snoozedUntil) > now;
}
