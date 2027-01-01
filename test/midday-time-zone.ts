// A browser time zone where it is now between 12:00 and 1:00 PM. A page leaves
// the date out of a time today, so a test that reads times or days would fail
// when midnight falls within it.
export function middayTimeZone(now = new Date()) {
  const behind = now.getUTCHours() - 12;
  // The sign is reversed in these names: Etc/GMT+5 is five hours behind UTC.
  return `Etc/GMT${behind < 0 ? "" : "+"}${behind}`;
}
