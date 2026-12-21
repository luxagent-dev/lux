// A new bug has two older event names. They mean the same thing, and saved
// agents may hold either, so choosing one chooses both.
export const bugAlertEvents = [
  "finding.confirmed",
  "finding.suspected",
] as const;
const isBugAlert = (event: string) =>
  (bugAlertEvents as readonly string[]).includes(event);

export const wantsBugAlerts = (events: readonly string[] | undefined) =>
  !events || events.some(isBugAlert);

// Settings show one choice, held by the first name.
export const shownAlerts = (events: readonly string[]) => [
  ...(events.some(isBugAlert) ? [bugAlertEvents[0]] : []),
  ...events.filter((event) => !isBugAlert(event)),
];
export const savedAlerts = (shown: readonly string[]) => [
  ...(shown.some(isBugAlert) ? bugAlertEvents : []),
  ...shown.filter((event) => !isBugAlert(event)),
];
