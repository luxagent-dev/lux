// How full a spend meter is. It has no other dependencies, so the homepage
// demo's static copy can draw the same meter.
export function spendMeterFill(spent: number, limit: number) {
  const percent =
    limit > 0 ? Math.min(100, (Math.max(0, spent) / limit) * 100) : 0;
  return {
    percent,
    level: percent >= 90 ? "high" : percent >= 50 ? "mid" : "low",
  };
}
